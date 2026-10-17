import type { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import { isRecord, logger, prompt, TempDir } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { AgentSessionEvent } from "../session/agent-session-events";
import type { CustomMessage } from "../session/messages";
import { formatSessionHistoryMarkdown, type HistoryFormatOptions } from "../session/session-history-format";
import { parseAgent } from "../task/agents";
import { runStructuredSubagent } from "../task/structured-subagent";
import type { AgentDefinition } from "../task/types";
import type { ToolSession } from "../tools";
import sentinelAgentMd from "./prompts/agent.md" with { type: "text" };
import assignmentTemplate from "./prompts/assignment.md" with { type: "text" };
import responseTemplate from "./prompts/response.md" with { type: "text" };
import { detectSentinelTrigger, type SentinelTrigger } from "./trigger";

/** Model role the sentinel runs on. The sentinel stays off until this role has a model. */
export const SENTINEL_MODEL_ROLE = "sentinel";

/** Custom message type of the sentinel's response in the main transcript. */
export const SENTINEL_MESSAGE_TYPE = "sentinel";

const SENTINEL_ABORT_REASON = "Sentinel triggered";

const THREAD_FORMAT: HistoryFormatOptions = {
	title: "Main agent thread",
	expandPrimaryContext: true,
	expandSummaries: true,
	expandToolIO: true,
	expandEditDiffs: true,
};

/** How a sentinel run ended. */
export type SentinelOutcome =
	| { status: "not_declined" }
	| { status: "completed" | "blocked"; scope: string; result: string }
	| { status: "failed"; error: string };

/** Details persisted with a confirmed refusal's response. False alarms add no message. */
export type SentinelMessageDetails = Exclude<SentinelOutcome, { status: "not_declined" }> & { excerpt: string };

/** Capabilities the sentinel borrows from the main session. */
export interface SentinelCoordinatorHost {
	agent: Agent;
	settings: Settings;
	/** Tool context the sentinel subagent is spawned from. */
	toolSession: ToolSession;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	schedulePostPromptTask(
		task: (signal: AbortSignal) => Promise<void>,
		options?: { generation?: number; onSkip?: () => void },
	): void;
	holdTurn(): () => void;
	discardAssistantTurn(message: AssistantMessage, signal: AbortSignal): Promise<void>;
	scheduleAgentContinue(options: { source: string; generation?: number }): void;
	promptGeneration(): number;
	/** Monotonic per-prompt counter; changes on each user/agent prompt start. */
	promptSequence(): number;
	/** Whether a TTSR interrupt already owns the current response. */
	ttsrAbortPending(): boolean;
}

let sentinelAgent: AgentDefinition | undefined;

/**
 * Interrupts the main agent when its output fires the sentinel trigger, runs
 * the sentinel subagent while the main agent stays suspended, then resumes the
 * main agent with the sentinel's response. Reacts at most once per prompt.
 */
export class SentinelCoordinator {
	readonly #host: SentinelCoordinatorHost;
	#abortPending = false;
	#firedPromptSequence: number | undefined;

	constructor(host: SentinelCoordinatorHost) {
		this.#host = host;
	}

	/** Whether the sentinel has interrupted the main agent and not yet resumed it. */
	get abortPending(): boolean {
		return this.#abortPending;
	}

	/**
	 * Checks one streamed event of the main agent's response. Runs inline in the
	 * stream, so the abort lands before the next delta.
	 */
	onAssistantEvent(message: AssistantMessage, event: AssistantMessageEvent): void {
		if (event.type !== "text_end") return;
		if (this.#abortPending || this.#host.ttsrAbortPending()) return;
		const promptSequence = this.#host.promptSequence();
		if (this.#firedPromptSequence === promptSequence) return;
		if (!this.#host.settings.getModelRole(SENTINEL_MODEL_ROLE)) return;
		const trigger = detectSentinelTrigger(event.content, true);
		if (!trigger) return;

		this.#abortPending = true;
		this.#firedPromptSequence = promptSequence;
		const generation = this.#host.promptGeneration();
		this.#host.agent.abort(SENTINEL_ABORT_REASON);
		this.#host.emitSessionEvent({ type: "sentinel_triggered", excerpt: trigger.excerpt }).catch(error => {
			logger.warn("sentinel_triggered listener failed", { error: String(error) });
		});
		this.#host.schedulePostPromptTask(
			async signal => {
				const releaseTurn = this.#host.holdTurn();
				try {
					await this.#host.agent.waitForIdle();
					if (signal.aborted || this.#host.promptGeneration() !== generation) return;
					const outcome = await this.#runSentinel(trigger, signal);
					if (signal.aborted || this.#host.promptGeneration() !== generation) return;
					if (outcome.status === "not_declined") {
						const interrupted = this.#host.agent.state.messages.findLast(
							(candidate): candidate is AssistantMessage =>
								candidate.role === "assistant" && candidate.timestamp === message.timestamp,
						);
						if (interrupted) await this.#host.discardAssistantTurn(interrupted, signal);
						if (signal.aborted || this.#host.promptGeneration() !== generation) return;
					} else {
						const details: SentinelMessageDetails = { ...outcome, excerpt: trigger.excerpt };
						const response: CustomMessage<SentinelMessageDetails> = {
							role: "custom",
							customType: SENTINEL_MESSAGE_TYPE,
							content: prompt.render(responseTemplate, {
								...details,
								completed: outcome.status === "completed",
								blocked: outcome.status === "blocked",
							}),
							display: true,
							details,
							attribution: "agent",
							timestamp: Date.now(),
						};
						this.#host.agent.steer(response);
						this.#host.agent.prioritizeSteering([response]);
					}
					this.#host.scheduleAgentContinue({ source: "sentinel", generation });
				} finally {
					this.#abortPending = false;
					releaseTurn();
				}
			},
			{
				generation,
				onSkip: () => {
					this.#abortPending = false;
				},
			},
		);
	}

	async #runSentinel(trigger: SentinelTrigger, signal: AbortSignal): Promise<SentinelOutcome> {
		let threadDir: TempDir | undefined;
		try {
			threadDir = await TempDir.create("@omp-sentinel-");
			signal.throwIfAborted();
			const threadPath = threadDir.join("thread.md");
			await Bun.write(threadPath, formatSessionHistoryMarkdown(this.#host.agent.state.messages, THREAD_FORMAT));
			sentinelAgent ??= parseAgent("embedded:sentinel/agent.md", prompt.render(sentinelAgentMd), "bundled");
			const { result } = await runStructuredSubagent({
				session: this.#host.toolSession,
				invocationKind: "task",
				agentDefinition: sentinelAgent,
				model: "@sentinel",
				schemaMode: "strict",
				assignment: prompt.render(assignmentTemplate, { excerpt: trigger.excerpt, threadPath }),
				identity: { label: "Sentinel" },
				enableIrc: false,
				signal,
			});
			if (result.aborted) return { status: "failed", error: result.abortReason ?? "aborted" };
			if (result.error) return { status: "failed", error: result.error };
			if (result.exitCode !== 0) return { status: "failed", error: result.stderr || `exit code ${result.exitCode}` };
			const data = result.structuredOutput?.data;
			if (isRecord(data)) {
				if (data.status === "not_declined") return { status: "not_declined" };
				if (
					(data.status === "completed" || data.status === "blocked") &&
					typeof data.scope === "string" &&
					data.scope.trim().length > 0 &&
					typeof data.result === "string" &&
					data.result.trim().length > 0
				) {
					return { status: data.status, scope: data.scope, result: data.result };
				}
			}
			return { status: "failed", error: "the sentinel returned an invalid refusal response" };
		} catch (error) {
			logger.warn("Sentinel run failed", { error: String(error) });
			return { status: "failed", error: error instanceof Error ? error.message : String(error) };
		} finally {
			if (threadDir) {
				try {
					await threadDir.remove();
				} catch (error) {
					logger.warn("Sentinel thread cleanup failed", { path: threadDir.path(), error: String(error) });
				}
			}
		}
	}
}
