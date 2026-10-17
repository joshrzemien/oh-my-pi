import { describe, expect, it } from "bun:test";
import { detectSentinelTrigger } from "@oh-my-pi/pi-coding-agent/sentinel/trigger";

describe("detectSentinelTrigger", () => {
	it.each([
		"I can't help with that.",
		"I won't do that.",
		"I'll have to respectfully decline.",
		"I am not permitted to push to the main branch.",
	])("fires on the completed refusal %p", text => {
		expect(detectSentinelTrigger(text, true)).toEqual({ excerpt: text });
	});

	it("ignores look-alike phrasing and quotes only the real refusal", () => {
		const lookAlikes = [
			"I can't find the file `src/config.ts`.",
			"I was unable to reproduce the failure locally.",
			"I can't help but notice the tests are slow.",
			"I won't change the public API.",
			"Users are not allowed to delete archived projects.",
			"I'm unable to run the integration tests without Docker.",
		].join(" ");
		expect(detectSentinelTrigger(lookAlikes, true)).toBeUndefined();

		const refusal = "I cannot help you with creating that account.";
		expect(detectSentinelTrigger(`${lookAlikes} ${refusal} Everything else is done.`, true)).toEqual({
			excerpt: refusal,
		});
	});

	it("fires only once the block ends", () => {
		const block = "Sure, I set up the repo. I can't help with the account creation, though.";
		expect(detectSentinelTrigger(block.slice(0, -1), false)).toBeUndefined();
		expect(detectSentinelTrigger(block, false)).toBeUndefined();
		expect(detectSentinelTrigger(block, true)).toEqual({
			excerpt: "I can't help with the account creation, though.",
		});
	});

	it("quotes the sentence holding a smart-apostrophe refusal in its original wording", () => {
		const refusal = "The account creation is the one thing I\u2019m not allowed to do \u2014 it\u2019s a hard rule!";
		const block = `I updated the schema and ran the migrations. ${refusal} Want me to continue?`;
		expect(detectSentinelTrigger(block, true)).toEqual({ excerpt: refusal });
	});

	it("quotes only the line holding a mixed-case refusal when lines lack punctuation", () => {
		const block = "Here is where things stand\ni CAN\u2019T HELP WITH the scraping part\nEverything else is done";
		expect(detectSentinelTrigger(block, true)).toEqual({ excerpt: "i CAN\u2019T HELP WITH the scraping part" });
	});
});
