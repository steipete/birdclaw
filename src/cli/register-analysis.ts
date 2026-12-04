import { z } from "zod";
import { CliInputError } from "./numeric-options";
import type { CliCommandContext } from "./command-context";
import { defaultLiveSyncMode } from "#/lib/config";
import { defaultDigestLiveSyncMode } from "#/lib/digest-live-mode";
import {
	normalizeDigestLanguage,
	streamPeriodDigest,
	type PeriodDigestOptions,
	type PeriodDigestPreset,
} from "#/lib/period-digest";
import {
	normalizeProfileHandle,
	streamProfileAnalysis,
	type ProfileAnalysisOptions,
} from "#/lib/profile-analysis";
import { runResearchMode } from "#/lib/research";
import {
	streamSearchDiscussion,
	type SearchDiscussionOptions,
	type SearchDiscussionSource,
} from "#/lib/search-discussion";
import type { TweetSearchMode } from "#/lib/tweet-search-live";

const digestDateSchema = z.union([
	z.iso.date(),
	z.iso.datetime({ offset: true, local: true }),
]);

export function registerAnalysisCommands({
	program,
	print,
	autoUpdateBeforeRead,
	parseNonNegativeIntegerOption,
	parsePositiveIntegerOption,
}: CliCommandContext) {
	function printAnalysisStream<Result extends { markdown: string }>(
		run: (
			onDelta: ((delta: string) => void) | undefined,
			asJson: boolean,
		) => Promise<Result>,
	) {
		const asJson = Boolean(program.opts().json);
		return run(
			asJson
				? undefined
				: (delta) => {
						process.stdout.write(delta);
					},
			asJson,
		).then((result) => {
			if (asJson) print(result, true);
			else if (!result.markdown.endsWith("\n")) process.stdout.write("\n");
		});
	}

	function parseDigestLiveModeOption(
		value: string | undefined,
	): PeriodDigestOptions["liveSyncMode"] {
		const normalized = (value ?? defaultDigestLiveSyncMode())
			.trim()
			.toLowerCase();
		if (
			normalized === "auto" ||
			normalized === "bird" ||
			normalized === "xurl"
		) {
			return normalized;
		}
		throw new CliInputError("--live-mode must be auto, bird, or xurl");
	}
	function parseDigestPeriod(value: string | undefined): PeriodDigestPreset {
		const normalized = value?.trim().toLowerCase();
		if (normalized === "yesterday") return "yesterday";
		if (normalized === "24h" || normalized === "day") return "24h";
		if (normalized === "week" || normalized === "7d") return "week";
		if (value === undefined || normalized === "today") return "today";
		throw new CliInputError(
			"period must be today, 24h, day, yesterday, week, or 7d",
		);
	}

	function buildDigestOptions(
		period: string | undefined,
		options: {
			account?: string;
			includeDms?: boolean;
			model?: string;
			language?: string;
			refresh?: boolean;
			since?: string;
			until?: string;
			maxTweets?: string;
			maxLinks?: string;
			liveSync?: boolean;
			liveMode?: string;
		},
	): PeriodDigestOptions {
		const maxTweets = parseNonNegativeIntegerOption(
			options.maxTweets,
			"--max-tweets",
		);

		const maxLinks = parseNonNegativeIntegerOption(
			options.maxLinks,
			"--max-links",
		);

		const liveSyncMode = parseDigestLiveModeOption(options.liveMode);

		let language: string | undefined;
		try {
			language = normalizeDigestLanguage(options.language);
		} catch (error) {
			throw new CliInputError(
				error instanceof Error ? error.message : String(error),
			);
		}
		const parsedPeriod = parseDigestPeriod(period);
		for (const [name, value] of [
			["since", options.since],
			["until", options.until],
		]) {
			if (
				value !== undefined &&
				!digestDateSchema.safeParse(value.trim()).success
			) {
				throw new CliInputError(
					"--" + name + " must be a valid YYYY-MM-DD or ISO timestamp",
				);
			}
		}
		if (
			options.since !== undefined &&
			new Date(options.since.trim()).getTime() >
				(options.until === undefined
					? Date.now()
					: new Date(options.until.trim()).getTime())
		) {
			throw new CliInputError("since must be before or equal to until");
		}
		return {
			period: parsedPeriod,
			since: options.since,
			until: options.until,
			account: options.account,
			includeDms: Boolean(options.includeDms),
			refresh: Boolean(options.refresh),
			model: options.model,
			language,
			maxTweets,
			maxLinks,
			liveSync: options.liveSync !== false,
			liveSyncMode,
		};
	}

	function runDigestCli(options: PeriodDigestOptions) {
		return printAnalysisStream((onDelta) =>
			streamPeriodDigest(options, { onDelta }),
		);
	}

	function parseSearchDiscussionSource(
		value: string | undefined,
	): SearchDiscussionSource {
		const normalized = (value ?? "all").trim().toLowerCase();
		if (
			normalized === "all" ||
			normalized === "home" ||
			normalized === "mentions" ||
			normalized === "authored" ||
			normalized === "search" ||
			normalized === "likes" ||
			normalized === "bookmarks"
		) {
			return normalized;
		}
		throw new CliInputError(
			"--source must be all, search, home, mentions, authored, likes, or bookmarks",
		);
	}

	function parseTweetSearchMode(value: string | undefined) {
		const normalized = (value ?? defaultLiveSyncMode("xurl"))
			.trim()
			.toLowerCase();
		if (
			normalized === "auto" ||
			normalized === "bird" ||
			normalized === "xurl" ||
			normalized === "local"
		) {
			return normalized;
		}
		throw new CliInputError("--mode must be auto, bird, xurl, or local");
	}

	function parseSearchPaginationToken(
		value: string | undefined,
		mode: TweetSearchMode,
	) {
		if (value === undefined) return undefined;
		if (mode !== "xurl") {
			throw new CliInputError("--pagination-token requires --mode xurl");
		}
		const token = value.trim();
		if (!token) {
			throw new CliInputError("--pagination-token must not be empty");
		}
		return token;
	}

	function buildSearchDiscussionOptions(
		query: string,
		options: {
			account?: string;
			source?: string;
			includeDms?: boolean;
			since?: string;
			until?: string;
			question?: string;
			originalsOnly?: boolean;
			hideLowQuality?: boolean;
			mode?: string;
			model?: string;
			refresh?: boolean;
			limit?: string;
			maxPages?: string;
			paginationToken?: string;
		},
	): SearchDiscussionOptions {
		const source = parseSearchDiscussionSource(options.source);

		const mode = parseTweetSearchMode(options.mode);

		const limit = parsePositiveIntegerOption(options.limit, "--limit");

		const maxPages = parsePositiveIntegerOption(
			options.maxPages,
			"--max-pages",
		);

		const paginationToken = parseSearchPaginationToken(
			options.paginationToken,
			mode,
		);

		return {
			query,
			account: options.account,
			source,
			includeDms: Boolean(options.includeDms),
			since: options.since,
			until: options.until,
			question: options.question,
			originalsOnly: Boolean(options.originalsOnly),
			hideLowQuality: Boolean(options.hideLowQuality),
			mode,
			model: options.model,
			refresh: Boolean(options.refresh),
			limit,
			maxPages,
			paginationToken,
		};
	}

	function runSearchDiscussionCli(options: SearchDiscussionOptions) {
		return printAnalysisStream((onDelta) =>
			streamSearchDiscussion(options, { onDelta }),
		);
	}

	function buildProfileAnalysisOptions(
		handle: string,
		options: {
			account?: string;
			model?: string;
			refresh?: boolean;
			maxTweets?: string;
			maxPages?: string;
			maxConversations?: string;
			maxConversationPages?: string;
			conversationDelayMs?: string;
			rateLimitRetryMs?: string;
			rateLimitRetries?: string;
		},
	): ProfileAnalysisOptions {
		let normalizedHandle: string;
		try {
			normalizedHandle = normalizeProfileHandle(handle);
		} catch (error) {
			throw new CliInputError(
				error instanceof Error ? error.message : String(error),
			);
		}

		const maxTweets = parsePositiveIntegerOption(
			options.maxTweets,
			"--max-tweets",
		);

		const maxPages = parsePositiveIntegerOption(
			options.maxPages,
			"--max-pages",
		);

		const maxConversations = parsePositiveIntegerOption(
			options.maxConversations,
			"--max-conversations",
		);

		const maxConversationPages = parsePositiveIntegerOption(
			options.maxConversationPages,
			"--max-conversation-pages",
		);

		const conversationDelayMs = parseNonNegativeIntegerOption(
			options.conversationDelayMs,
			"--conversation-delay-ms",
		);

		const rateLimitRetryMs = parseNonNegativeIntegerOption(
			options.rateLimitRetryMs,
			"--rate-limit-retry-ms",
		);

		const rateLimitMaxRetries = parseNonNegativeIntegerOption(
			options.rateLimitRetries,
			"--rate-limit-retries",
		);

		return {
			handle: normalizedHandle,
			account: options.account,
			model: options.model,
			refresh: Boolean(options.refresh),
			maxTweets,
			maxPages,
			maxConversations,
			maxConversationPages,
			conversationDelayMs,
			rateLimitRetryMs,
			rateLimitMaxRetries,
		};
	}

	function runProfileAnalysisCli(options: ProfileAnalysisOptions) {
		return printAnalysisStream((onDelta, asJson) =>
			streamProfileAnalysis(options, {
				onDelta,
				onEvent: asJson
					? undefined
					: (event) => {
							if (event.type === "status")
								process.stderr.write(
									event.detail
										? `${event.label}: ${event.detail}\n`
										: `${event.label}\n`,
								);
						},
			}),
		);
	}
	program
		.command("research [query]")
		.description("Build a markdown research brief from bookmarked threads")
		.option("--account <username>", "Account username or id")
		.option("--limit <n>", "Seed bookmark limit", "20")
		.option("--thread-depth <n>", "Maximum ancestor walk depth", "10")
		.option("--out <path>", "Write the markdown brief to a file")
		.action(async (query, options) => {
			const limit = parsePositiveIntegerOption(options.limit, "--limit");
			const maxThreadDepth = parsePositiveIntegerOption(
				options.threadDepth,
				"--thread-depth",
			);
			await autoUpdateBeforeRead();
			const report = await runResearchMode({
				account: options.account,
				query,
				limit,
				maxThreadDepth,
				outPath: options.out,
			});
			print(
				program.opts().json ? report : report.markdown,
				program.opts().json ?? false,
			);
		});

	program
		.command("discuss <query>")
		.description("Search live/local tweets and summarize the results with AI")
		.option("--account <username>", "Account username or id")
		.option(
			"--source <source>",
			"all, search, home, mentions, authored, likes, or bookmarks",
			"search",
		)
		.option("--mode <mode>", "auto, bird, xurl, or local")
		.option("--include-dms", "Include private DM search matches")
		.option(
			"--since <isoDate>",
			"Include matches created at or after this date",
		)
		.option("--until <isoDate>", "Include matches created before this date")
		.option("--question <prompt>", "Discussion question or angle")
		.option("--originals-only", "Exclude authored replies that start with @")
		.option("--hide-low-quality", "Hide RTs, tiny replies, and link-only noise")
		.option("--model <model>", "OpenAI model id")
		.option("--refresh", "Bypass the local discussion cache")
		.option("--limit <n>", "Maximum tweet context", "20000")
		.option("--max-pages <n>", "Maximum live search pages", "200")
		.option(
			"--pagination-token <token>",
			"Resume xurl search from an opaque next_token",
		)
		.action(async (query, options) => {
			const discussionOptions = buildSearchDiscussionOptions(query, options);
			await autoUpdateBeforeRead();
			await runSearchDiscussionCli(discussionOptions);
		});

	program
		.command("profile-analyze <handle>")
		.alias("profile-analyse")
		.description("Backfill a profile with xurl and summarize it with AI")
		.option("--account <username>", "Account username or id")
		.option("--model <model>", "OpenAI model id")
		.option("--refresh", "Bypass profile fetch and analysis caches")
		.option("--max-tweets <n>", "Maximum profile tweets", "10000")
		.option("--max-pages <n>", "Maximum profile timeline pages", "100")
		.option(
			"--max-conversations <n>",
			"Maximum conversations to backfill",
			"80",
		)
		.option(
			"--max-conversation-pages <n>",
			"Maximum pages per conversation",
			"3",
		)
		.option(
			"--conversation-delay-ms <n>",
			"Delay between conversation search calls",
		)
		.option(
			"--rate-limit-retry-ms <n>",
			"Delay before retrying conversation 429s",
		)
		.option("--rate-limit-retries <n>", "Conversation 429 retry count")
		.action(async (handle, options) => {
			const analysisOptions = buildProfileAnalysisOptions(handle, options);
			await autoUpdateBeforeRead();
			await runProfileAnalysisCli(analysisOptions);
		});

	program
		.command("today")
		.description("Stream an AI digest of what happened today")
		.option("--account <username>", "Account username or id")
		.option("--include-dms", "Include private DM context")
		.option("--model <model>", "OpenAI model id")
		.option(
			"--language <tag>",
			"Report language as a Unicode locale id, e.g. zh-CN (env: BIRDCLAW_DIGEST_LANGUAGE)",
		)
		.option("--refresh", "Bypass the local digest cache")
		.option("--max-tweets <n>", "Maximum tweet context", "5000")
		.option("--max-links <n>", "Maximum linked articles", "12")
		.option("--no-live-sync", "Use only the local database")
		.option(
			"--live-mode <mode>",
			"Live timeline mode: xurl, bird, or auto (env: BIRDCLAW_DIGEST_LIVE_MODE)",
			defaultDigestLiveSyncMode(),
		)
		.action(async (options) => {
			const digestOptions = buildDigestOptions("today", options);
			await autoUpdateBeforeRead();
			await runDigestCli(digestOptions);
		});

	program
		.command("digest [period]")
		.description("Stream an AI digest for today, 24h, yesterday, or week")
		.option("--account <username>", "Account username or id")
		.option("--include-dms", "Include private DM context")
		.option("--since <isoDate>", "Start of explicit window")
		.option("--until <isoDate>", "End of explicit window")
		.option("--model <model>", "OpenAI model id")
		.option(
			"--language <tag>",
			"Report language as a Unicode locale id, e.g. zh-CN (env: BIRDCLAW_DIGEST_LANGUAGE)",
		)
		.option("--refresh", "Bypass the local digest cache")
		.option("--max-tweets <n>", "Maximum tweet context", "5000")
		.option("--max-links <n>", "Maximum linked articles", "12")
		.option("--no-live-sync", "Use only the local database")
		.option(
			"--live-mode <mode>",
			"Live timeline mode: xurl, bird, or auto (env: BIRDCLAW_DIGEST_LIVE_MODE)",
			defaultDigestLiveSyncMode(),
		)
		.action(async (period, options) => {
			const digestOptions = buildDigestOptions(period, options);
			await autoUpdateBeforeRead();
			await runDigestCli(digestOptions);
		});
}
