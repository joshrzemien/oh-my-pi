import { Text } from "../components/text";
import { Container } from "../tui";
import {
	MessageNoticeComponent,
	type MessageNoticeNativePresentation,
	type MessageNoticePresentation,
} from "../chrome/message-notice";
import { theme } from "../theme";
import { expandKeyHint, replaceTabs } from "../render/render-utils";
import { span, text } from "../native/describe";

const COLLAPSED_EXCERPT_LINES = 2;

/**
 * Transcript notice shown when the sentinel interrupts the main agent: the
 * main agent is paused while the sentinel responds to the quoted excerpt.
 */
export class SentinelNotificationComponent extends Container {
	readonly #excerpt: string;
	readonly #notice: MessageNoticeComponent;

	constructor(excerpt: string) {
		super();
		this.#excerpt = replaceTabs(excerpt).trim();
		this.#notice = new MessageNoticeComponent({
			presentation: context => this.#presentation(context.expanded),
			nativePresentation: () => this.#nativePresentation(),
			role: "omp.notice.sentinel",
		});
		this.addChild(this.#notice);
	}

	setToolActivityVisible(visible: boolean): void {
		this.#notice.setToolActivityVisible(visible);
	}

	setExpanded(expanded: boolean): void {
		this.#notice.setExpanded(expanded);
	}

	isExpanded(): boolean {
		return this.#notice.isExpanded();
	}

	#nativePresentation(): MessageNoticeNativePresentation {
		const head = [span("Sentinel reviewing a possible refusal: ", "warning"), span("main agent paused", "strong")];
		const body = this.#excerpt ? [text([span(this.#excerpt, "em")], { wrap: "word", key: "excerpt" })] : [];
		return { head, body, inline: { icon: "shield-alert" } };
	}

	#presentation(expanded: boolean): MessageNoticePresentation {
		const header = `Sentinel reviewing a possible refusal — ${theme.bold("main agent paused")}`;
		if (!this.#excerpt) return { icon: theme.icon.warning, header };
		const lines = this.#excerpt.split("\n");
		const truncated = !expanded && lines.length > COLLAPSED_EXCERPT_LINES;
		const shown = truncated ? `${lines.slice(0, COLLAPSED_EXCERPT_LINES).join("\n")}…` : this.#excerpt;
		const body = [new Text(theme.italic(shown), 0, 0)];
		if (truncated) body.push(new Text(theme.italic(` (${expandKeyHint()} to expand)`), 0, 0));
		return { icon: theme.icon.warning, header, body };
	}
}
