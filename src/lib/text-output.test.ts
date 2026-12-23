import { describe, expect, it } from "vitest";
import { escapeLine, escapeText } from "./text-output";

describe("text output", () => {
	it("shows control characters as codes", () => {
		const text = "a\u0007\u001b[1mb\u007f\u009b\u2028\u2029";
		const shown = "a\\u0007\\u001b[1mb\\u007f\\u009b\\u2028\\u2029";
		expect(escapeLine(text)).toBe(shown);
		expect(escapeText(text)).toBe(shown);
	});

	it("keeps labels on one line and preserves body layout", () => {
		expect(escapeLine("a\tb\r\nc")).toBe("a\\u0009b\\u000d\\u000ac");
		expect(escapeText("a\tb\r\nc\rd")).toBe("a\tb\nc\\u000dd");
	});

	it("keeps emoji, combining marks, and non-Latin text", () => {
		const text = "👋🏽 👩‍👩‍👧 e\u0301 שלום 日本語";
		expect(escapeLine(text)).toBe(text);
		expect(escapeText(text)).toBe(text);
	});
});
