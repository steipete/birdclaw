function controlCode(character: string) {
	return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** Shows control characters, tabs, and line breaks as codes to keep a label on one line. */
export function escapeLine(text: string) {
	return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, controlCode);
}

/** Shows control characters as codes while keeping tabs and line breaks. */
export function escapeText(text: string) {
	return text
		.replaceAll("\r\n", "\n")
		.replace(
			/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g,
			controlCode,
		);
}
