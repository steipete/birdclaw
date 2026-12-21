import {
	installAccountSyncLaunchAgent,
	parseAccountSyncSteps,
	runAccountSyncJob,
} from "#/lib/account-sync-job";
import {
	installBookmarkSyncLaunchAgent,
	runBookmarkSyncJob,
} from "#/lib/bookmark-sync-job";
import type { Command } from "commander";
import { parseLiveSyncMode } from "#/lib/live-sync-engine";
import type { CliCommandContext } from "./command-context";

function collectRuntimeArg(value: string, previous: string[]) {
	return [...previous, value];
}

function configureAgent(command: Command, interval: string) {
	return command
		.option("--label <label>", "LaunchAgent label")
		.option("--interval-seconds <seconds>", "Launch interval", interval)
		.option(
			"--program <path>",
			"birdclaw executable or source entry",
			"birdclaw",
		)
		.option("--runtime <absolute-path>", "Runtime executable for --program")
		.option(
			"--runtime-arg <value>",
			"Repeatable runtime argument (for example --runtime-arg=--no-env-file)",
			collectRuntimeArg,
			[],
		);
}

function configureOutput(command: Command) {
	return command
		.option("--env-path <path>", "Shell env file to source before running")
		.option("--env-file <path>", "Deprecated alias for --env-path")
		.option("--stdout <path>", "launchd stdout path")
		.option("--stderr <path>", "launchd stderr path")
		.option("--launch-agents-dir <path>", "LaunchAgents directory")
		.option("--no-load", "Write plist without loading it");
}

export function registerJobCommands({
	program,
	print,
	parsePositiveLimitOption,
}: CliCommandContext) {
	const jobsCommand = program
		.command("jobs")
		.description("Run and install background Birdclaw jobs")
		.hook("preAction", (_command, actionCommand) => {
			const options = actionCommand.opts();
			parsePositiveLimitOption(options.limit, "--limit");
			parsePositiveLimitOption(options.maxPages, "--max-pages");
		});

	jobsCommand
		.command("sync-account")
		.description(
			"Refresh live account timelines and append a JSONL audit entry",
		)
		.option("--account <username>", "Account username or id")
		.option(
			"--steps <steps>",
			"Comma list: timeline,mentions,mention-threads,likes,bookmarks,dms",
		)
		.option(
			"--mode <mode>",
			"auto, xurl, or bird; mention threads use xurl",
			"auto",
		)
		.option("--limit <n>", "Per-page/result limit", "100")
		.option("--max-pages <n>", "Stop after N pages", "3")
		.option("--cache-ttl <seconds>", "Live-cache freshness window", "120")
		.option("--refresh", "Bypass live-cache freshness window")
		.option(
			"--allow-bird-account",
			"Assert bird cookies match --account for Bird-backed steps",
		)
		.option("--log <path>", "Audit JSONL path")
		.action(async (options) => {
			const result = await runAccountSyncJob({
				account: options.account,
				steps: parseAccountSyncSteps(options.steps),
				mode: parseLiveSyncMode(options.mode, "auto"),
				limit: Number(options.limit),
				maxPages: Number(options.maxPages),
				refresh: Boolean(options.refresh),
				cacheTtlMs: Number(options.cacheTtl) * 1000,
				allowBirdAccount: Boolean(options.allowBirdAccount),
				logPath: options.log,
			});
			print(result, true);
			if (!result.ok) process.exitCode = 1;
		});

	const accountAgent = jobsCommand
		.command("install-account-launchd")
		.description("Install a LaunchAgent that runs account sync");
	configureAgent(accountAgent, "1800")
		.option("--account <username>", "Account username or id")
		.option(
			"--steps <steps>",
			"Comma list: timeline,mentions,mention-threads,likes,bookmarks,dms",
		)
		.option(
			"--mode <mode>",
			"auto, xurl, or bird; mention threads use xurl",
			"auto",
		)
		.option("--limit <n>", "Per-page/result limit", "100")
		.option("--max-pages <n>", "Stop after N pages", "3")
		.option("--cache-ttl <seconds>", "Live-cache freshness window", "120")
		.option("--no-refresh", "Allow live-cache reuse")
		.option(
			"--allow-bird-account",
			"Assert bird cookies match --account for Bird-backed steps",
		)
		.option("--log <path>", "Audit JSONL path");
	configureOutput(accountAgent).action(async (options) => {
		const intervalSeconds = parsePositiveLimitOption(
			options.intervalSeconds,
			"--interval-seconds",
		);

		const result = await installAccountSyncLaunchAgent({
			label: options.label,
			intervalSeconds,
			program: options.program,
			runtime: options.runtime,
			runtimeArgs: options.runtimeArg,
			account: options.account,
			steps: parseAccountSyncSteps(options.steps),
			mode: parseLiveSyncMode(options.mode, "auto"),
			limit: Number(options.limit),
			maxPages: Number(options.maxPages),
			refresh: options.refresh,
			allowBirdAccount: Boolean(options.allowBirdAccount),
			cacheTtlSeconds: Number(options.cacheTtl),
			logPath: options.log,
			envFile: options.envPath ?? options.envFile,
			stdoutPath: options.stdout,
			stderrPath: options.stderr,
			launchAgentsDir: options.launchAgentsDir,
			load: options.load,
		});
		print(result, true);
	});

	jobsCommand
		.command("sync-bookmarks")
		.description("Refresh live bookmarks and append a JSONL audit entry")
		.option("--account <username>", "Account username or id")
		.option("--mode <mode>", "auto, xurl, or bird", "auto")
		.option("--limit <n>", "Per-page/result limit", "100")
		.option("--all", "Fetch every retrievable page")
		.option("--max-pages <n>", "Stop after N pages (default: 5 unless --all)")
		.option("--cache-ttl <seconds>", "Live-cache freshness window", "120")
		.option("--refresh", "Bypass live-cache freshness window")
		.option("--log <path>", "Audit JSONL path")
		.action(async (options) => {
			const result = await runBookmarkSyncJob({
				account: options.account,
				mode: parseLiveSyncMode(options.mode, "auto"),
				limit: Number(options.limit),
				all: options.all,
				maxPages: options.maxPages ? Number(options.maxPages) : undefined,
				refresh: Boolean(options.refresh),
				cacheTtlMs: Number(options.cacheTtl) * 1000,
				logPath: options.log,
			});
			print(result, true);
			if (!result.ok) process.exitCode = 1;
		});

	const bookmarkAgent = jobsCommand
		.command("install-bookmarks-launchd")
		.description("Install a LaunchAgent that runs bookmark sync every 3 hours")
		.option("--account <username>", "Account username or id");
	configureAgent(bookmarkAgent, "10800")
		.option("--mode <mode>", "auto, xurl, or bird", "auto")
		.option("--limit <n>", "Per-page/result limit", "100")
		.option("--all", "Fetch every retrievable page")
		.option("--max-pages <n>", "Stop after N pages (default: 5 unless --all)")
		.option("--cache-ttl <seconds>", "Live-cache freshness window", "120")
		.option("--no-refresh", "Allow live-cache reuse")
		.option("--log <path>", "Audit JSONL path");
	configureOutput(bookmarkAgent).action(async (options) => {
		const intervalSeconds = parsePositiveLimitOption(
			options.intervalSeconds,
			"--interval-seconds",
		);

		const result = await installBookmarkSyncLaunchAgent({
			account: options.account,
			label: options.label,
			intervalSeconds,
			program: options.program,
			runtime: options.runtime,
			runtimeArgs: options.runtimeArg,
			mode: parseLiveSyncMode(options.mode, "auto"),
			limit: Number(options.limit),
			all: options.all,
			maxPages: options.maxPages ? Number(options.maxPages) : undefined,
			refresh: options.refresh,
			cacheTtlSeconds: Number(options.cacheTtl),
			logPath: options.log,
			envFile: options.envPath ?? options.envFile,
			stdoutPath: options.stdout,
			stderrPath: options.stderr,
			launchAgentsDir: options.launchAgentsDir,
			load: options.load,
		});
		print(result, true);
	});
}
