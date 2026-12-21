import type { Command } from "commander";
import {
	addBlock,
	listBlocks,
	recordBlock,
	removeBlock,
	syncBlocks,
} from "#/lib/blocks";
import { addMute, listMutes, recordMute, removeMute } from "#/lib/mutes";
import { importBlocklist } from "#/lib/blocklist";
import { CliInputError } from "./numeric-options";
import type { CliCommandContext } from "./command-context";

export function registerModerationCommands({
	program,
	print,
	asJson,
}: CliCommandContext) {
	function mutation(
		command: Command,
		run:
			| typeof addBlock
			| typeof removeBlock
			| typeof addMute
			| typeof removeMute,
	) {
		command
			.option("--account <username>", "Account username or id", "acct_primary")
			.option("--transport <mode>", "auto, bird, or xurl")
			.action(async (query, { account, transport }) => {
				if (
					transport !== undefined &&
					transport !== "auto" &&
					transport !== "bird" &&
					transport !== "xurl"
				) {
					throw new CliInputError("--transport must be auto, bird, or xurl");
				}
				print(await run(account, query, { transport }), asJson());
			});
	}

	function list(
		command: Command,
		label: string,
		read: typeof listBlocks | typeof listMutes,
	) {
		command
			.command("list")
			.option("--account <username>", "Account username or id")
			.option("--search <query>", label)
			.option("--limit <n>", "Limit results", "50")
			.action(({ account, search, limit }) => {
				print(read({ account, search, limit: Number(limit) }), asJson());
			});
	}

	function record(
		command: Command,
		kind: "block" | "mute",
		save: typeof recordBlock | typeof recordMute,
	) {
		command
			.command("record <query>")
			.description(
				`Record a known-good remote ${kind} locally without another live write`,
			)
			.option("--account <username>", "Account username or id", "acct_primary")
			.action(async (query, { account }) => {
				print(await save(account, query), asJson());
			});
	}

	const blocks = program
		.command("blocks")
		.description("Maintain the local blocklist");
	list(blocks, "Filter blocked profiles", listBlocks);
	mutation(blocks.command("add <query>"), addBlock);
	mutation(blocks.command("remove <query>"), removeBlock);
	blocks
		.command("sync")
		.option("--account <username>", "Account username or id", "acct_primary")
		.action(async (options) => {
			const result = await syncBlocks(options.account);
			print(result, asJson());
		});

	blocks
		.command("import <path>")
		.description("Import a newline-delimited blocklist file")
		.option("--account <username>", "Account username or id", "acct_primary")
		.action(async (filePath, options) => {
			const result = await importBlocklist(options.account, filePath);
			print(result, asJson());
		});

	record(blocks, "block", recordBlock);
	const mutes = program
		.command("mutes")
		.description("Maintain the local mute list");
	list(mutes, "Filter muted profiles", listMutes);
	mutation(mutes.command("add <query>"), addMute);
	mutation(mutes.command("remove <query>"), removeMute);
	record(mutes, "mute", recordMute);
	mutation(
		program.command("ban <query>").description("Alias for blocks add"),
		addBlock,
	);
	mutation(
		program.command("unban <query>").description("Alias for blocks remove"),
		removeBlock,
	);
	mutation(
		program.command("mute <query>").description("Mute a user for one account"),
		addMute,
	);
	mutation(
		program
			.command("unmute <query>")
			.description("Unmute a user for one account"),
		removeMute,
	);
}
