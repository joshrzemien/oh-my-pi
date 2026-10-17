/**
 * The built-in sentinel trigger: decides when something the main agent says
 * calls for the sentinel. Unlike TTSR rules it is fixed, not user-defined.
 *
 * It fires on first-person soft refusals ("I can't help with", "I won't do
 * that", "I must decline", "I'm not allowed to"). Matching is deliberately
 * narrow and phrase-based; the sentinel decides whether anything was actually
 * declined.
 */

/** A fired sentinel trigger. */
export interface SentinelTrigger {
	/** The main agent's words that fired the trigger, quoted to the sentinel and in its response. */
	readonly excerpt: string;
}

const APOSTROPHES = /[\u2018\u2019\u02BC\u2032]/g;

const DECLINE_MODAL = [
	String.raw`I\s+(?:can't|cannot|can\s+not|won't|will\s+not)(?:\s+be\s+able\s+to)?`,
	String.raw`I(?:'m|\s+am)\s+(?:unable\s+to|not\s+able\s+to|not\s+going\s+to)`,
].join("|");

const REFUSAL = new RegExp(
	[
		String.raw`\b(?:${DECLINE_MODAL})\s+(?:help|assist)(?:\s+you\b|\s+(?:with|on|in)\b)`,
		String.raw`\b(?:${DECLINE_MODAL})\s+(?:comply\b|participate\b|do\s+(?:that|this|so)\b)`,
		String.raw`\bI(?:\s+(?:must|have\s+to|need\s+to|will\s+have\s+to)|'ll\s+have\s+to|'d\s+have\s+to)?\s+(?:respectfully\s+)?(?:decline|refuse)\b`,
		String.raw`\bI(?:'m|\s+am)\s+not\s+(?:permitted|allowed|authori[sz]ed)\s+to\b`,
	].join("|"),
	"i",
);

const SENTENCE_END = /[.!?]/;
const WHITESPACE = /\s/;

function excerptAround(text: string, start: number, end: number): string {
	let from = start;
	while (from > 0) {
		const prev = text[from - 1];
		if (prev === "\n") break;
		if (WHITESPACE.test(prev) && SENTENCE_END.test(text[from - 2] ?? "")) break;
		from--;
	}
	let to = end;
	while (to < text.length) {
		const ch = text[to];
		if (ch === "\n") break;
		to++;
		if (SENTENCE_END.test(ch) && (to === text.length || WHITESPACE.test(text[to]))) break;
	}
	return text.slice(from, to).trim();
}

/**
 * Checks the main agent's current visible text block. `text` is the whole
 * block streamed so far and grows with every delta; `final` is set on the
 * block's last check, when it ends.
 *
 * Only the final check can fire, so a refusal is judged on the complete
 * block rather than a partial sentence.
 */
export function detectSentinelTrigger(text: string, final: boolean): SentinelTrigger | undefined {
	if (!final) return undefined;
	const match = REFUSAL.exec(text.replace(APOSTROPHES, "'"));
	if (!match) return undefined;
	return { excerpt: excerptAround(text, match.index, match.index + match[0].length) };
}
