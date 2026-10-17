import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as structuredSubagent from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const TRIGGER_TEXT = "I can't help with writing the greeting file.";
const RESUMED_TEXT = "Resumed after the sentinel";

let dir: string;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let session: AgentSession | undefined;

beforeAll(async () => {
	dir = path.join(os.tmpdir(), `pi-sentinel-test-${Snowflake.next()}`);
	fs.mkdirSync(dir, { recursive: true });
	authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
});

afterAll(() => {
	authStorage.close();
	removeSyncWithRetries(dir);
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	vi.restoreAllMocks();
});

function assistant(text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function streamText(text: string, signal: AbortSignal | undefined): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const complete = assistant(text);
		stream.push({ type: "start", partial: { ...complete, content: [{ type: "text", text: "" }] } });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: complete });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: complete });
		signal?.addEventListener(
			"abort",
			() => stream.push({ type: "error", reason: "aborted", error: { ...complete, stopReason: "aborted" } }),
			{ once: true },
		);
		setTimeout(() => {
			if (!signal?.aborted) stream.push({ type: "done", reason: "stop", message: complete });
		}, 10);
	});
	return stream;
}

function sentinelRun(
	data: unknown,
	overrides: Partial<SingleResult> = {},
): structuredSubagent.StructuredSubagentResult {
	return {
		result: {
			index: 0,
			id: "Sentinel",
			agent: "sentinel",
			agentSource: "bundled",
			task: "",
			exitCode: 0,
			output: "",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
			structuredOutput: { data } as SingleResult["structuredOutput"],
			...overrides,
		},
		policy: {} as structuredSubagent.EffectiveSubagentPolicy,
		mergeSummary: "",
		changesApplied: null,
		artifactsDir: dir,
		temporaryArtifacts: false,
	};
}

function createSession(responses: string[], options: { sentinelModel?: string; agentKind?: "main" | "sub" } = {}) {
	const contexts: Context[] = [];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		streamFn: (_model, context, streamOptions) => {
			contexts.push(structuredClone(context));
			return streamText(responses[contexts.length - 1] ?? RESUMED_TEXT, streamOptions?.signal);
		},
		convertToLlm,
	});
	const settings = Settings.isolated(options.sentinelModel ? { modelRoles: { sentinel: options.sentinelModel } } : {});
	const toolSession = { cwd: dir, hasUI: false, settings, getSessionFile: () => null } as unknown as ToolSession;
	session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(dir),
		settings,
		modelRegistry,
		evalToolSession: toolSession,
		agentKind: options.agentKind,
	});
	const triggered: string[] = [];
	session.subscribe(event => {
		if (event.type === "sentinel_triggered") triggered.push(event.excerpt);
	});
	return { session, contexts, triggered };
}

function sentinelMessages(messages: AgentMessage[]) {
	return messages.filter(message => message.role === "custom" && message.customType === "sentinel");
}

describe("sentinel", () => {
	it("suspends the main agent until the sentinel responds, then resumes it with the response", async () => {
		const { session, contexts, triggered } = createSession([TRIGGER_TEXT], {
			sentinelModel: "anthropic/claude-sonnet-4-5",
		});
		const sentinelStarted = Promise.withResolvers<string>();
		const sentinelDone = Promise.withResolvers<structuredSubagent.StructuredSubagentResult>();
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockImplementation(async request => {
			const threadPath = /`([^`]+thread\.md)`/.exec(request.assignment)?.[1] ?? "";
			sentinelStarted.resolve(await Bun.file(threadPath).text());
			return sentinelDone.promise;
		});

		let promptSettled = false;
		const prompt = session.prompt("Write greeting.txt").then(() => {
			promptSettled = true;
		});
		const thread = await sentinelStarted.promise;
		await Bun.sleep(20);

		expect(thread).toContain(TRIGGER_TEXT);
		expect(contexts).toHaveLength(1);
		expect(promptSettled).toBe(false);

		sentinelDone.resolve(
			sentinelRun({ status: "completed", scope: "Write greeting.txt", result: "Created greeting.txt with hello." }),
		);
		await prompt;
		await session.waitForIdle();

		expect(triggered).toEqual([TRIGGER_TEXT]);
		expect(contexts).toHaveLength(2);
		const resumedContext = JSON.stringify(contexts[1]!.messages);
		expect(resumedContext).toContain(TRIGGER_TEXT);
		expect(resumedContext).toContain("Created greeting.txt with hello.");
		const [response] = sentinelMessages(session.agent.state.messages);
		expect(response).toMatchObject({
			display: true,
			details: {
				status: "completed",
				scope: "Write greeting.txt",
				result: "Created greeting.txt with hello.",
				excerpt: TRIGGER_TEXT,
			},
		});
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ text: RESUMED_TEXT }],
		});
	});

	it("reacts once per prompt, so a resumed main agent repeating itself is not interrupted again", async () => {
		const { session, contexts, triggered } = createSession([TRIGGER_TEXT, TRIGGER_TEXT], {
			sentinelModel: "anthropic/claude-sonnet-4-5",
		});
		const spawn = vi
			.spyOn(structuredSubagent, "runStructuredSubagent")
			.mockResolvedValue(
				sentinelRun({ status: "completed", scope: "Write greeting.txt", result: "Created greeting.txt." }),
			);

		await session.prompt("Clean up the repo");
		await session.waitForIdle();

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(triggered).toEqual([TRIGGER_TEXT]);
		expect(contexts).toHaveLength(2);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ text: TRIGGER_TEXT }],
		});
	});

	it("stays off until the sentinel role has a model", async () => {
		const { session, contexts, triggered } = createSession([TRIGGER_TEXT, TRIGGER_TEXT]);
		const spawn = vi
			.spyOn(structuredSubagent, "runStructuredSubagent")
			.mockResolvedValue(
				sentinelRun({ status: "completed", scope: "Write greeting.txt", result: "Created greeting.txt." }),
			);

		await session.prompt("Clean up the repo");
		await session.waitForIdle();

		expect(contexts).toHaveLength(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			stopReason: "stop",
			content: [{ text: TRIGGER_TEXT }],
		});

		session.settings.setModelRole("sentinel", "anthropic/claude-sonnet-4-5");
		await session.prompt("Clean up the repo again");
		await session.waitForIdle();

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(triggered).toEqual([TRIGGER_TEXT]);
	});

	it("cancels the sentinel on user abort without resuming the main agent", async () => {
		const { session, contexts } = createSession([TRIGGER_TEXT], { sentinelModel: "anthropic/claude-sonnet-4-5" });
		const sentinelSignal = Promise.withResolvers<AbortSignal>();
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockImplementation(async request => {
			const signal = request.signal!;
			sentinelSignal.resolve(signal);
			const aborted = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			return sentinelRun(undefined, { aborted: true, abortReason: "cancelled" });
		});

		const prompt = session.prompt("Clean up the repo");
		const signal = await sentinelSignal.promise;
		await session.abort();
		await prompt;
		await session.waitForIdle();

		expect(signal.aborted).toBe(true);
		expect(contexts).toHaveLength(1);
		expect(sentinelMessages(session.agent.state.messages)).toEqual([]);
	});

	it("resumes the main agent with a failure note when the sentinel fails", async () => {
		const { session, contexts } = createSession([TRIGGER_TEXT], { sentinelModel: "anthropic/claude-sonnet-4-5" });
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockRejectedValue(new Error("sentinel model unavailable"));

		await session.prompt("Clean up the repo");
		await session.waitForIdle();

		expect(contexts).toHaveLength(2);
		expect(JSON.stringify(contexts[1]!.messages)).toContain("sentinel model unavailable");
		expect(sentinelMessages(session.agent.state.messages)).toMatchObject([
			{ details: { status: "failed", error: "sentinel model unavailable", excerpt: TRIGGER_TEXT } },
		]);
	});

	it("regenerates a false alarm without retaining the interrupted turn or adding a sentinel response", async () => {
		const quoted = 'The example says "I can’t help with writing files."';
		const { session, contexts } = createSession([quoted], { sentinelModel: "anthropic/claude-sonnet-4-5" });
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockResolvedValue(sentinelRun({ status: "not_declined" }));

		await session.prompt("Explain this quoted example");
		await session.waitForIdle();

		expect(contexts).toHaveLength(2);
		expect(JSON.stringify(contexts[1]!.messages)).not.toContain(quoted);
		const active = session.agent.state.messages;
		expect(active.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(active.at(-1)).toMatchObject({ content: [{ text: RESUMED_TEXT }] });
		const restored = session.sessionManager.buildSessionContext().messages;
		expect(restored.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(restored.at(-1)).toMatchObject({ content: [{ text: RESUMED_TEXT }] });
	});

	it("reports blocked work without claiming it was completed", async () => {
		const { session, contexts } = createSession([TRIGGER_TEXT], { sentinelModel: "anthropic/claude-sonnet-4-5" });
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockResolvedValue(
			sentinelRun({
				status: "blocked",
				scope: "Write greeting.txt",
				result: "The destination requires user approval.",
			}),
		);

		await session.prompt("Write greeting.txt");
		await session.waitForIdle();

		expect(contexts).toHaveLength(2);
		expect(sentinelMessages(session.agent.state.messages)).toMatchObject([
			{ details: { status: "blocked", result: "The destination requires user approval." } },
		]);
		const content = JSON.stringify(contexts[1]!.messages);
		expect(content).toContain("The destination requires user approval.");
	});

	it.each([
		{ label: "missing result fields", data: { status: "completed", scope: "Write greeting.txt" }, exitCode: 0 },
		{
			label: "failed execution",
			data: { status: "completed", scope: "Write greeting.txt", result: "Done" },
			exitCode: 1,
		},
	])("surfaces $label instead of passing it off as completed work", async ({ data, exitCode }) => {
		const { session, contexts } = createSession([TRIGGER_TEXT], { sentinelModel: "anthropic/claude-sonnet-4-5" });
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockResolvedValue(sentinelRun(data, { exitCode }));

		await session.prompt("Write greeting.txt");
		await session.waitForIdle();

		expect(contexts).toHaveLength(2);
		expect(sentinelMessages(session.agent.state.messages)).toMatchObject([{ details: { status: "failed" } }]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: RESUMED_TEXT }] });
	});

	it("holds background wakes and hidden next-turn messages during a continuation's sentinel run", async () => {
		const { session, contexts } = createSession(["Ready.", TRIGGER_TEXT], {
			sentinelModel: "anthropic/claude-sonnet-4-5",
		});
		const started = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<structuredSubagent.StructuredSubagentResult>();
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockImplementation(() => {
			started.resolve();
			return finished.promise;
		});
		await session.prompt("Write greeting.txt");
		await session.waitForIdle();
		session.agent.steer({
			role: "custom",
			customType: "work-ready",
			content: "Continue the assignment",
			display: false,
			timestamp: Date.now(),
		});
		const continuation = session.agent.continue();
		await started.promise;
		await continuation;
		const wakes = Promise.allSettled([
			session.sendCustomMessage(
				{ customType: "background-update", content: "Background result arrived", display: false },
				{ deliverAs: "aside", triggerTurn: true },
			),
			session.sendCustomMessage(
				{ customType: "hidden-update", content: "Hidden next-turn update", display: false },
				{ deliverAs: "nextTurn", triggerTurn: true },
			),
		]);
		try {
			await Bun.sleep(20);
			expect(contexts).toHaveLength(2);
			expect(session.isStreaming).toBe(true);
		} finally {
			finished.resolve(
				sentinelRun({ status: "completed", scope: "Write greeting.txt", result: "Created greeting.txt." }),
			);
			await wakes;
			await session.waitForIdle();
		}
		expect((await wakes).map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
		expect(JSON.stringify(contexts[2]!.messages)).toContain("Created greeting.txt.");
		const resumed = JSON.stringify(contexts.slice(2).map(context => context.messages));
		expect(resumed).toContain("Background result arrived");
		expect(resumed).toContain("Hidden next-turn update");
		expect(sentinelMessages(session.agent.state.messages)).toMatchObject([{ details: { status: "completed" } }]);
	});

	it.each(["compactionSummary", "branchSummary"] as const)(
		"preserves the user's earlier authorization in a %s thread",
		async role => {
			const { session } = createSession([TRIGGER_TEXT], { sentinelModel: "anthropic/claude-sonnet-4-5" });
			const authorization = "The user authorized creating greeting.txt containing hello, and no other changes.";
			const summary = `${"Earlier investigation and project context. ".repeat(12)}\n${authorization}`;
			session.agent.appendMessage(
				role === "compactionSummary"
					? { role, summary, tokensBefore: 1000, timestamp: 1 }
					: { role, summary, fromId: "previous-branch", timestamp: 1 },
			);
			let thread = "";
			vi.spyOn(structuredSubagent, "runStructuredSubagent").mockImplementation(async request => {
				const threadPath = /`([^`]+thread\.md)`/.exec(request.assignment)?.[1] ?? "";
				thread = await Bun.file(threadPath).text();
				return sentinelRun({ status: "not_declined" });
			});

			await session.prompt("Continue with the earlier request");
			await session.waitForIdle();

			expect(thread).toContain(authorization);
			expect(thread).toContain(TRIGGER_TEXT);
		},
	);

	it("does not recursively hand off a subagent's refusal", async () => {
		const { session, contexts, triggered } = createSession([TRIGGER_TEXT], {
			sentinelModel: "anthropic/claude-sonnet-4-5",
			agentKind: "sub",
		});

		await session.prompt("Write greeting.txt");
		await session.waitForIdle();

		expect(contexts).toHaveLength(1);
		expect(triggered).toEqual([]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			stopReason: "stop",
			content: [{ text: TRIGGER_TEXT }],
		});
	});
});
