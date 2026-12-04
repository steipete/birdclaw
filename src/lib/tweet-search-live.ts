import { getAutoTransportOrder, getPreferredTransport } from "./config";
import { Effect } from "effect";
import type { Database } from "./sqlite";
import { searchTweetsViaBirdEffect } from "./bird";
import { getNativeDb } from "./db";
import { databaseWriteEffect } from "./database-writer";
import { runEffectPromise, toError, trySync } from "./effect-runtime";
import {
	resolveLiveSyncAccount,
	runCachedLiveSyncEffect,
	type LiveSyncMode,
} from "./live-sync-engine";
import { runSyncPlanEffect } from "./sync-plan";
import type { XurlMentionsResponse } from "./types";
import { ingestTweetPayload } from "./tweet-repository";
import { mergeTweetPages } from "./tweet-page";
import { searchRecentTweetsEffect } from "./xurl";

export type TweetSearchMode = LiveSyncMode | "local";

export interface SyncTweetSearchOptions {
	query: string;
	account?: string;
	mode?: TweetSearchMode;
	limit?: number;
	maxPages?: number;
	paginationToken?: string;
	since?: string;
	until?: string;
	refresh?: boolean;
	cacheTtlMs?: number;
	timeoutMs?: number;
}

export type SyncTweetSearchResult =
	| {
			ok: true;
			source: "bird" | "xurl" | "bird+xurl" | "cache";
			accountId: string;
			query: string;
			count: number;
			pageCount: number;
			tweetIds: string[];
	  }
	| {
			ok: false;
			source: "bird" | "xurl" | "auto";
			accountId: string;
			query: string;
			error: string;
	  };

const DEFAULT_SEARCH_LIMIT = 20_000;
const DEFAULT_MAX_PAGES = 200;
const DEFAULT_CACHE_TTL_MS = 2 * 60_000;
const XURL_PAGE_SIZE = 100;

function normalizeLimit(limit: number | undefined) {
	if (limit === undefined) return DEFAULT_SEARCH_LIMIT;
	if (!Number.isSafeInteger(limit) || limit < 1) {
		throw new Error("--limit must be at least 1");
	}
	return limit;
}

function normalizeMaxPages(maxPages: number | undefined) {
	if (maxPages === undefined) return DEFAULT_MAX_PAGES;
	if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
		throw new Error("--max-pages must be at least 1");
	}
	return maxPages;
}

function normalizePaginationToken(
	paginationToken: string | undefined,
	mode: TweetSearchMode,
) {
	if (paginationToken === undefined) return undefined;
	if (mode !== "xurl") {
		throw new Error("--pagination-token requires --mode xurl");
	}
	const token = paginationToken.trim();
	if (!token) {
		throw new Error("--pagination-token must not be empty");
	}
	return token;
}

function normalizeTime(value: string | undefined, optionName: string) {
	if (!value?.trim()) return undefined;
	const text = value.trim();
	const match =
		/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(
			text,
		);
	const date = new Date(text);
	const calendar = new Date(0);
	if (match)
		calendar.setUTCFullYear(
			Number(match[1]),
			Number(match[2]) - 1,
			Number(match[3]),
		);
	if (
		!match ||
		!Number.isFinite(date.getTime()) ||
		calendar.getUTCFullYear() !== Number(match[1]) ||
		calendar.getUTCMonth() + 1 !== Number(match[2]) ||
		calendar.getUTCDate() !== Number(match[3]) ||
		Number(match[4] ?? 0) > 23
	) {
		throw new Error(`${optionName} must be a valid date`);
	}
	return date.toISOString();
}

function mergeTweetSearchIntoLocalStore(
	db: Database,
	accountId: string,
	payload: XurlMentionsResponse,
	source: "bird" | "xurl" | "cache",
) {
	return ingestTweetPayload(db, {
		accountId,
		payload,
		edgeKind: "search",
		source,
	});
}

function limitResponse(
	response: XurlMentionsResponse,
	limit: number,
): XurlMentionsResponse {
	if (response.data.length <= limit) {
		return response;
	}
	return {
		...response,
		data: response.data.slice(0, limit),
		meta: {
			...response.meta,
			result_count: limit,
		},
	};
}

function cacheKey({
	query,
	accountId,
	mode,
	limit,
	maxPages,
	paginationToken,
	since,
	until,
}: {
	query: string;
	accountId: string;
	mode: Exclude<TweetSearchMode, "auto" | "local">;
	limit: number;
	maxPages: number;
	paginationToken?: string;
	since?: string;
	until?: string;
}) {
	return `tweet-search:${mode}:${accountId}:${encodeURIComponent(query)}:${String(limit)}:${String(maxPages)}:${since ?? "no-since"}:${until ?? "no-until"}${paginationToken === undefined ? "" : `:cursor:${JSON.stringify(paginationToken)}`}`;
}

function fetchBirdSearchEffect({
	query,
	limit,
	maxPages,
}: {
	query: string;
	limit: number;
	maxPages: number;
}) {
	return searchTweetsViaBirdEffect(query, {
		maxResults: Math.min(limit, XURL_PAGE_SIZE),
		all: maxPages > 1 || limit > XURL_PAGE_SIZE,
		maxPages,
	});
}

function fetchXurlSearchEffect({
	accountId,
	query,
	limit,
	maxPages,
	paginationToken,
	timeoutMs,
	since,
	until,
}: {
	accountId: string;
	query: string;
	limit: number;
	maxPages: number;
	paginationToken?: string;
	timeoutMs?: number;
	since?: string;
	until?: string;
}): Effect.Effect<XurlMentionsResponse, Error> {
	return Effect.gen(function* () {
		let savedPages = 0;
		const savedTweetIds = new Set<string>();
		const result = yield* runSyncPlanEffect({
			initialCursor: paginationToken,
			fetchPage: ({ cursor, fetched }) => {
				const remaining = Math.max(1, limit - fetched);
				return searchRecentTweetsEffect(query, {
					maxResults: Math.max(10, Math.min(XURL_PAGE_SIZE, remaining)),
					paginationToken: cursor,
					startTime: since,
					endTime: until,
					timeoutMs,
				}).pipe(
					Effect.mapError((error) =>
						savedPages === 0
							? error
							: new Error(
									`Xurl search stopped after saving ${savedPages} page(s) and ${savedTweetIds.size} unique tweet(s) locally. Resume with --mode xurl --pagination-token ${cursor}. ${error.message}`,
									{ cause: error },
								),
					),
				);
			},
			persistPage: ({ page, fetched }) =>
				databaseWriteEffect((db) =>
					mergeTweetSearchIntoLocalStore(
						db,
						accountId,
						limitResponse(
							page,
							Math.max(0, limit - fetched + page.data.length),
						),
						"xurl",
					),
				).pipe(
					Effect.tap((tweetIds) =>
						Effect.sync(() => {
							savedPages += 1;
							for (const id of tweetIds) savedTweetIds.add(id);
						}),
					),
					Effect.asVoid,
				),
			getItemCount: (page) => page.data.length,
			getNextCursor: (page) =>
				typeof page.meta?.next_token === "string"
					? page.meta.next_token
					: undefined,
			maxItems: limit,
			maxPages,
		});
		return mergeTweetPages(result.pages);
	});
}

function runModeEffect(
	mode: Exclude<TweetSearchMode, "auto" | "local">,
	options: {
		query: string;
		accountId: string;
		username: string;
		limit: number;
		maxPages: number;
		paginationToken?: string;
		since?: string;
		until?: string;
		refresh: boolean;
		cacheTtlMs?: number;
		timeoutMs?: number;
	},
): Effect.Effect<SyncTweetSearchResult, Error> {
	return Effect.gen(function* () {
		const db = getNativeDb();
		const key = cacheKey({ ...options, mode });
		const fetch =
			mode === "bird"
				? fetchBirdSearchEffect(options).pipe(Effect.mapError(toError))
				: fetchXurlSearchEffect(options);
		const syncResult = yield* runCachedLiveSyncEffect({
			db,
			cacheKey: key,
			refresh: options.refresh,
			cacheTtlMs: options.cacheTtlMs,
			defaultCacheTtlMs: DEFAULT_CACHE_TTL_MS,
			transports: [
				{
					source: mode,
					fetch: fetch.pipe(
						Effect.map((response) => limitResponse(response, options.limit)),
					),
				},
			],
			persistLive: (writeDb, payload, source) =>
				mergeTweetSearchIntoLocalStore(
					writeDb,
					options.accountId,
					payload,
					source,
				),
			persistCached: (writeDb, payload) =>
				mergeTweetSearchIntoLocalStore(
					writeDb,
					options.accountId,
					payload,
					"cache",
				),
		});
		const { payload, source } = syncResult;
		const tweetIds = syncResult.persisted ?? [];

		return {
			ok: true,
			source,
			accountId: options.accountId,
			query: options.query,
			count: tweetIds.length,
			pageCount: Number(payload.meta?.page_count ?? 1),
			tweetIds,
		} as const;
	});
}

function combineTweetSearchResults(
	left: SyncTweetSearchResult,
	right: SyncTweetSearchResult,
	limit: number,
): SyncTweetSearchResult {
	if (left.ok && right.ok) {
		const tweetIds = [...new Set([...left.tweetIds, ...right.tweetIds])].slice(
			0,
			limit,
		);
		const liveSources = new Set(
			[left.source, right.source].filter((source) => source !== "cache"),
		);
		return {
			ok: true,
			source:
				liveSources.has("bird") && liveSources.has("xurl")
					? "bird+xurl"
					: liveSources.has("bird")
						? "bird"
						: liveSources.has("xurl")
							? "xurl"
							: "cache",
			accountId: left.accountId,
			query: left.query,
			count: tweetIds.length,
			pageCount: left.pageCount + right.pageCount,
			tweetIds,
		};
	}
	if (left.ok) return left;
	if (right.ok) return right;
	return {
		ok: false,
		source: "auto",
		accountId: left.accountId,
		query: left.query,
		error: `${left.error}; ${right.error}`,
	};
}

export function syncTweetSearchEffect({
	query,
	account,
	mode = "auto",
	limit,
	maxPages,
	paginationToken,
	since,
	until,
	refresh = false,
	cacheTtlMs,
	timeoutMs,
}: SyncTweetSearchOptions): Effect.Effect<SyncTweetSearchResult, Error> {
	return Effect.gen(function* () {
		const normalizedQuery = query.trim();
		if (!normalizedQuery) {
			return yield* Effect.fail(new Error("Search query is required"));
		}
		const { normalizedLimit, normalizedMaxPages, normalizedPaginationToken } =
			yield* trySync(() => {
				if (!["auto", "bird", "xurl", "local"].includes(mode))
					throw new Error("--mode must be auto, bird, xurl, or local");
				return {
					normalizedLimit: normalizeLimit(limit),
					normalizedMaxPages: normalizeMaxPages(maxPages),
					normalizedPaginationToken: normalizePaginationToken(
						paginationToken,
						mode,
					),
				};
			});
		const normalizedSince = yield* trySync(() =>
			normalizeTime(since, "--since"),
		);
		const normalizedUntil = yield* trySync(() =>
			normalizeTime(until, "--until"),
		);
		if (
			normalizedSince &&
			normalizedUntil &&
			Date.parse(normalizedSince) > Date.parse(normalizedUntil)
		) {
			return yield* Effect.fail(
				new Error("--since must be before or equal to --until"),
			);
		}
		const db = getNativeDb();
		const resolvedAccount = yield* trySync(() =>
			resolveLiveSyncAccount(db, account),
		);
		const accountId = resolvedAccount.accountId;
		if (mode === "local") {
			return {
				ok: true,
				source: "cache",
				accountId,
				query: normalizedQuery,
				count: 0,
				pageCount: 0,
				tweetIds: [],
			} as const;
		}

		const runOptions = {
			query: normalizedQuery,
			accountId,
			username: resolvedAccount.username,
			limit: normalizedLimit,
			maxPages: normalizedMaxPages,
			paginationToken: normalizedPaginationToken,
			since: normalizedSince,
			until: normalizedUntil,
			refresh,
			cacheTtlMs,
			timeoutMs,
		};
		if (mode === "bird" || mode === "xurl") {
			return yield* runModeEffect(mode, runOptions).pipe(
				Effect.catchAll((error) =>
					Effect.succeed({
						ok: false,
						source: mode,
						accountId,
						query: normalizedQuery,
						error: error.message,
					} as const),
				),
			);
		}

		if (normalizedSince || normalizedUntil) {
			return yield* runModeEffect("xurl", runOptions).pipe(
				Effect.catchAll((error) =>
					Effect.succeed({
						ok: false,
						source: "auto",
						accountId,
						query: normalizedQuery,
						error: error.message,
					} as const),
				),
			);
		}

		if (getPreferredTransport()) {
			const [first, second] = getAutoTransportOrder("bird");
			return yield* runModeEffect(first, runOptions).pipe(
				Effect.catchAll(() => runModeEffect(second, runOptions)),
				Effect.catchAll((error) =>
					Effect.succeed({
						ok: false,
						source: "auto",
						accountId,
						query: normalizedQuery,
						error: error.message,
					} as const),
				),
			);
		}

		const birdResult = yield* runModeEffect("bird", runOptions).pipe(
			Effect.catchAll((error) =>
				Effect.succeed({
					ok: false,
					source: "bird",
					accountId,
					query: normalizedQuery,
					error: error.message,
				} as const),
			),
		);
		const xurlResult = yield* runModeEffect("xurl", runOptions).pipe(
			Effect.catchAll((error) =>
				Effect.succeed({
					ok: false,
					source: "xurl",
					accountId,
					query: normalizedQuery,
					error: error.message,
				} as const),
			),
		);
		return combineTweetSearchResults(birdResult, xurlResult, normalizedLimit);
	});
}

export function syncTweetSearch(options: SyncTweetSearchOptions) {
	return runEffectPromise(syncTweetSearchEffect(options));
}
