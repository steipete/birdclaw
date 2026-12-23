// @vitest-environment node
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { createCommandContext } from "./command-context";
import { registerListCommands } from "./register-lists";

const name = "Buil\u0007ders\u001b[1m\nx\u009b 👋🏽";
const lists = [
	{ name, listId: "9", membershipStatus: "complete", memberResultCount: 1 },
];
vi.mock("#/lib/x-lists", () => ({
	listStoredXLists: () => lists,
	listStoredXListMembers: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

function output(args: string[]) {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	const program = new Command().option("--json").exitOverride();
	registerListCommands({
		...createCommandContext(program),
		autoUpdateBeforeRead: async () => {},
	});
	return program
		.parseAsync(args, { from: "user" })
		.then(() => String(log.mock.calls[0]?.[0]));
}

it("keeps List names on one line and shows control characters as codes", async () => {
	await expect(output(["lists", "list"])).resolves.toBe(
		"Buil\\u0007ders\\u001b[1m\\u000ax\\u009b 👋🏽\t9\tcomplete\t1/?",
	);
});

it("keeps original List names in JSON", async () => {
	expect(JSON.parse(await output(["--json", "lists", "list"]))).toEqual(lists);
});

it("keeps line breaks in printed text", () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	createCommandContext(new Command()).print("one\n\ttwo\u0007", false);
	expect(log).toHaveBeenCalledWith("one\n\ttwo\\u0007");
});
