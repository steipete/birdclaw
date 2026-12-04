// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Either } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBirdclawPathsForTests } from "./config";
import { getNativeDb, resetDatabaseForTests } from "./db";

const mocks = vi.hoisted(() => ({
	searchTweetsViaBird: vi.fn(),
	searchRecentTweets: vi.fn(),
}));

vi.mock("./bird", async () => ({
	searchTweetsViaBirdEffect: (...args: unknown[]) =>
		Effect.tryPromise({
			try: () => mocks.searchTweetsViaBird(...args),
			catch: (error) =>
				error instanceof Error ? error : new Error(String(error)),
		}),
}));

vi.mock("./xurl", async () => ({
	searchRecentTweetsEffect: (...args: unknown[]) =>
		Effect.tryPromise({
			try: () => mocks.searchRecentTweets(...args),
			catch: (error) =>
				error instanceof Error ? error : new Error(String(error)),
		}),
}));

const tempRoots: string[] = [];

function setupTempHome() {
	const tempRoot = mkdtempSync(path.join(os.tmpdir(), "birdclaw-search-"));
	tempRoots.push(tempRoot);
	process.env.BIRDCLAW_HOME = tempRoot;
	resetBirdclawPathsForTests();
	resetDatabaseForTests();
}

function payload(ids: string[], nextToken?: string) {
	const userId = (id: string) =>
		String(
			id.split("").reduce((sum, character) => sum + character.charCodeAt(0), 0),
		);
	return {
		data: ids.map((id, index) => ({
			id,
			author_id: userId(id),
			text: `Search result ${id} about local-first systems`,
			created_at: `2026-05-2${String(index)}T00:00:00.000Z`,
			conversation_id: id,
			entities: {},
			public_metrics: { like_count: 10 + index },
			edit_history_tweet_ids: [id],
		})),
		includes: {
			users: ids.map((id) => ({
				id: userId(id),
				username: `handle_${id}`,
				name: `Handle ${id}`,
				description: "Search profile",
				public_metrics: { followers_count: 100 },
			})),
		},
		meta: {
			result_count: ids.length,
			page_count: 1,
			...(nextToken ? { next_token: nextToken } : {}),
		},
	};
}

beforeEach(() => {
	setupTempHome();
	mocks.searchTweetsViaBird.mockReset();
	mocks.searchRecentTweets.mockReset();
});

afterEach(() => {
	delete process.env.BIRDCLAW_PREFERRED_TRANSPORT;
	resetDatabaseForTests();
	resetBirdclawPathsForTests();
	delete process.env.BIRDCLAW_HOME;
	vi.clearAllMocks();
	for (const tempRoot of tempRoots.splice(0)) {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

describe("live tweet search sync", () => {
	it("uses the preferred auto source without reading both transports, and falls back", async () => {
		setupTempHome();
		process.env.BIRDCLAW_PREFERRED_TRANSPORT = "bird";
		mocks.searchTweetsViaBird.mockResolvedValue(payload(["bird_preferred"]));
		mocks.searchRecentTweets.mockResolvedValue(payload(["xurl_fallback"]));
		const { syncTweetSearch } = await import("./tweet-search-live");
		await expect(
			syncTweetSearch({ query: "preferred", mode: "auto", refresh: true }),
		).resolves.toMatchObject({ source: "bird" });
		expect(mocks.searchRecentTweets).not.toHaveBeenCalled();
		mocks.searchTweetsViaBird.mockRejectedValueOnce(new Error("offline"));
		await expect(
			syncTweetSearch({ query: "preferred", mode: "auto", refresh: true }),
		).resolves.toMatchObject({ source: "xurl" });
	});

	it("stores bird search results as search edges and FTS rows", async () => {
		mocks.searchTweetsViaBird.mockResolvedValue(payload(["tweet_live_1"]));
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "bird",
			refresh: true,
			limit: 100,
		});

		expect(result).toMatchObject({
			ok: true,
			source: "bird",
			count: 1,
			tweetIds: ["tweet_live_1"],
		});
		const db = getNativeDb();
		expect(
			db
				.prepare(
					"select kind, source from tweet_account_edges where tweet_id = ?",
				)
				.get("tweet_live_1"),
		).toEqual({ kind: "search", source: "bird" });
		expect(
			db
				.prepare("select count(*) as count from tweets_fts where tweet_id = ?")
				.get("tweet_live_1"),
		).toEqual({ count: 1 });
	});

	it("validates query, account, limit, max-pages, and pagination token before live search", async () => {
		const { syncTweetSearch } = await import("./tweet-search-live");

		await expect(syncTweetSearch({ query: "  " })).rejects.toThrow(
			"Search query is required",
		);
		await expect(
			syncTweetSearch({ query: "local-first", limit: 0 }),
		).rejects.toThrow("--limit must be at least 1");
		await expect(
			syncTweetSearch({ query: "local-first", maxPages: 0 }),
		).rejects.toThrow("--max-pages must be at least 1");
		await expect(
			syncTweetSearch({ query: "local-first", paginationToken: "next" }),
		).rejects.toThrow("--pagination-token requires --mode xurl");
		await expect(
			syncTweetSearch({
				query: "local-first",
				mode: "local",
				paginationToken: "next",
			}),
		).rejects.toThrow("--pagination-token requires --mode xurl");
		await expect(
			syncTweetSearch({
				query: "local-first",
				mode: "xurl",
				paginationToken: "  ",
			}),
		).rejects.toThrow("--pagination-token must not be empty");
		await expect(
			syncTweetSearch({ query: "local-first", account: "missing" }),
		).rejects.toThrow("Unknown account: missing");
		expect(mocks.searchTweetsViaBird).not.toHaveBeenCalled();
		expect(mocks.searchRecentTweets).not.toHaveBeenCalled();
	});

	it("returns a local no-op result without touching live transports", async () => {
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "local",
			limit: 10,
		});

		expect(result).toMatchObject({
			ok: true,
			source: "cache",
			accountId: "acct_primary",
			query: "local-first",
			count: 0,
			pageCount: 0,
			tweetIds: [],
		});
		expect(mocks.searchTweetsViaBird).not.toHaveBeenCalled();
		expect(mocks.searchRecentTweets).not.toHaveBeenCalled();
	});

	it("captures explicit live transport failures", async () => {
		mocks.searchTweetsViaBird.mockRejectedValue(new Error("bird denied"));
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "bird",
			refresh: true,
			limit: 10,
		});

		expect(result).toMatchObject({
			ok: false,
			source: "bird",
			accountId: "acct_primary",
			query: "local-first",
			error: "bird denied",
		});
	});

	it("paginates xurl search and falls back from auto bird failures", async () => {
		mocks.searchTweetsViaBird.mockRejectedValue(new Error("bird unavailable"));
		mocks.searchRecentTweets
			.mockResolvedValueOnce(payload(["tweet_xurl_1"], "next"))
			.mockResolvedValueOnce(payload(["tweet_xurl_2"]));
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "auto",
			refresh: true,
			limit: 150,
			maxPages: 2,
		});

		expect(result).toMatchObject({
			ok: true,
			source: "xurl",
			count: 2,
			tweetIds: ["tweet_xurl_1", "tweet_xurl_2"],
		});
		expect(mocks.searchRecentTweets).toHaveBeenCalledTimes(2);
		expect(
			getNativeDb()
				.prepare(
					"select count(*) as count from tweet_account_edges where kind = 'search' and source = 'xurl'",
				)
				.get(),
		).toEqual({ count: 2 });
	});

	it("retains each xurl page before a later failure without caching an incomplete search", async () => {
		const db = getNativeDb();
		mocks.searchRecentTweets
			.mockResolvedValueOnce(payload(["retained"], "next"))
			.mockImplementationOnce(() => {
				expect(
					db.prepare("select text from tweets where id = ?").get("retained"),
				).toEqual({ text: "Search result retained about local-first systems" });
				throw new Error("402 credits depleted");
			});
		const { syncTweetSearch } = await import("./tweet-search-live");
		const options = {
			query: "retained",
			mode: "xurl" as const,
			limit: 150,
			maxPages: 2,
		};
		const result = await syncTweetSearch(options);
		expect(result).toMatchObject({
			ok: false,
			error:
				"Xurl search stopped after saving 1 page(s) and 1 unique tweet(s) locally. Resume with --mode xurl --pagination-token next. 402 credits depleted",
		});
		expect(
			db
				.prepare(
					"select kind, source from tweet_account_edges where tweet_id = ?",
				)
				.get("retained"),
		).toEqual({ kind: "search", source: "xurl" });
		expect(
			db
				.prepare(
					"select count(*) as count from tweets_fts where tweets_fts match 'retained'",
				)
				.get(),
		).toEqual({ count: 1 });
		expect(
			db
				.prepare(
					"select count(*) as count from sync_cache where cache_key like 'tweet-search:%'",
				)
				.get(),
		).toEqual({ count: 0 });
		mocks.searchRecentTweets.mockResolvedValueOnce(
			payload(["retained", "resumed"]),
		);
		expect(await syncTweetSearch(options)).toMatchObject({
			ok: true,
			source: "xurl",
			count: 2,
		});
		expect(mocks.searchRecentTweets).toHaveBeenCalledTimes(3);
	});

	it("resumes xurl search from a pagination token without reusing the head cache", async () => {
		mocks.searchRecentTweets
			.mockResolvedValueOnce(payload(["head"], "resume-here"))
			.mockResolvedValueOnce(payload(["resumed"], "after-resume"));
		const { syncTweetSearch } = await import("./tweet-search-live");
		const options = {
			query: "resumable",
			mode: "xurl" as const,
			limit: 100,
			maxPages: 1,
		};

		expect(await syncTweetSearch(options)).toMatchObject({
			ok: true,
			source: "xurl",
			tweetIds: ["head"],
		});
		const resumed = {
			...options,
			paginationToken: " resume-here ",
		};
		expect(await syncTweetSearch(resumed)).toMatchObject({
			ok: true,
			source: "xurl",
			tweetIds: ["resumed"],
		});
		expect(mocks.searchRecentTweets).toHaveBeenNthCalledWith(
			1,
			"resumable",
			expect.objectContaining({ paginationToken: undefined }),
		);
		expect(mocks.searchRecentTweets).toHaveBeenNthCalledWith(
			2,
			"resumable",
			expect.objectContaining({ paginationToken: "resume-here" }),
		);
		expect(await syncTweetSearch(resumed)).toMatchObject({
			ok: true,
			source: "cache",
			tweetIds: ["resumed"],
		});
		expect(await syncTweetSearch(options)).toMatchObject({
			ok: true,
			source: "cache",
			tweetIds: ["head"],
		});
		expect(mocks.searchRecentTweets).toHaveBeenCalledTimes(2);
	});

	it("counts retained tweets once across overlapping pages on failure", async () => {
		mocks.searchRecentTweets
			.mockResolvedValueOnce(payload(["retained"], "second"))
			.mockResolvedValueOnce(payload(["retained", "another"], "third"))
			.mockRejectedValueOnce(new Error("network unavailable"));
		const { syncTweetSearch } = await import("./tweet-search-live");

		expect(
			await syncTweetSearch({ query: "retained", mode: "xurl", maxPages: 3 }),
		).toMatchObject({
			ok: false,
			error:
				"Xurl search stopped after saving 2 page(s) and 2 unique tweet(s) locally. Resume with --mode xurl --pagination-token third. network unavailable",
		});
		expect(
			getNativeDb()
				.prepare(
					"select count(*) as count from tweet_account_edges where kind = 'search' and source = 'xurl'",
				)
				.get(),
		).toEqual({ count: 2 });
	});

	it("combines bird and xurl results for auto searches", async () => {
		mocks.searchTweetsViaBird.mockResolvedValue(
			payload(["tweet_bird_1", "tweet_shared", "tweet_bird_2"]),
		);
		mocks.searchRecentTweets.mockResolvedValueOnce(
			payload(["tweet_xurl_1", "tweet_shared"]),
		);
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "auto",
			refresh: true,
			limit: 3,
			maxPages: 2,
		});

		expect(result).toMatchObject({
			ok: true,
			source: "bird+xurl",
			count: 3,
			tweetIds: ["tweet_bird_1", "tweet_shared", "tweet_bird_2"],
		});
		expect(mocks.searchTweetsViaBird).toHaveBeenCalled();
		expect(mocks.searchRecentTweets).toHaveBeenCalled();
	});

	it("passes selected time bounds through to xurl search", async () => {
		mocks.searchRecentTweets.mockResolvedValueOnce(payload(["tweet_time_1"]));
		const { syncTweetSearch } = await import("./tweet-search-live");

		await syncTweetSearch({
			query: "local-first",
			mode: "xurl",
			refresh: true,
			limit: 100,
			since: "2026-05-24T00:00:00Z",
			until: "2026-05-24T12:00:00Z",
		});

		expect(mocks.searchRecentTweets).toHaveBeenCalledWith(
			"local-first",
			expect.objectContaining({
				startTime: "2026-05-24T00:00:00.000Z",
				endTime: "2026-05-24T12:00:00.000Z",
			}),
		);
	});

	it("uses the default xurl OAuth user for recent search on non-default accounts", async () => {
		getNativeDb()
			.prepare(
				"insert into accounts (id, name, handle, transport, is_default, created_at) values (?, ?, ?, ?, ?, ?)",
			)
			.run(
				"acct_openclaw",
				"OpenClaw",
				"@openclaw",
				"archive",
				0,
				"2026-05-31T00:00:00.000Z",
			);
		mocks.searchRecentTweets.mockResolvedValueOnce(payload(["tweet_xurl_1"]));
		const { syncTweetSearch } = await import("./tweet-search-live");

		await syncTweetSearch({
			query: "openclaw",
			account: "acct_openclaw",
			mode: "xurl",
			refresh: true,
			limit: 100,
		});

		expect(mocks.searchRecentTweets).toHaveBeenCalledWith(
			"openclaw",
			expect.not.objectContaining({ username: "openclaw" }),
		);
	});

	it("uses only xurl for auto searches with selected time bounds", async () => {
		mocks.searchTweetsViaBird.mockResolvedValue(payload(["tweet_unbounded"]));
		mocks.searchRecentTweets.mockResolvedValueOnce(payload(["tweet_time_1"]));
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "auto",
			refresh: true,
			limit: 100,
			since: "2026-05-24T00:00:00Z",
		});

		expect(result).toMatchObject({
			ok: true,
			source: "xurl",
			tweetIds: ["tweet_time_1"],
		});
		expect(mocks.searchTweetsViaBird).not.toHaveBeenCalled();
		expect(mocks.searchRecentTweets).toHaveBeenCalledWith(
			"local-first",
			expect.objectContaining({
				startTime: "2026-05-24T00:00:00.000Z",
			}),
		);
	});

	it("reports bounded auto failures without adding unbounded bird results", async () => {
		mocks.searchRecentTweets.mockRejectedValueOnce(new Error("xurl down"));
		mocks.searchTweetsViaBird.mockResolvedValueOnce(payload(["tweet_bird_1"]));
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "auto",
			refresh: true,
			limit: 100,
			since: "2026-05-24T00:00:00Z",
		});

		expect(result).toMatchObject({
			ok: false,
			source: "auto",
			error: "xurl down",
		});
		expect(mocks.searchRecentTweets).toHaveBeenCalled();
		expect(mocks.searchTweetsViaBird).not.toHaveBeenCalled();
	});

	it("reports auto failure when both live transports fail", async () => {
		mocks.searchTweetsViaBird.mockRejectedValue(new Error("bird unavailable"));
		mocks.searchRecentTweets.mockRejectedValue(new Error("xurl unauthorized"));
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "auto",
			refresh: true,
			limit: 10,
		});

		expect(result).toMatchObject({
			ok: false,
			source: "auto",
			accountId: "acct_primary",
			query: "local-first",
			error: "bird unavailable; xurl unauthorized",
		});
	});

	it("caps persisted xurl results to the requested limit", async () => {
		mocks.searchRecentTweets.mockResolvedValue(
			payload(["tweet_xurl_1", "tweet_xurl_2", "tweet_xurl_3"]),
		);
		const { syncTweetSearch } = await import("./tweet-search-live");

		const result = await syncTweetSearch({
			query: "local-first",
			mode: "xurl",
			refresh: true,
			limit: 1,
			maxPages: 1,
		});

		expect(result).toMatchObject({
			ok: true,
			source: "xurl",
			count: 1,
			tweetIds: ["tweet_xurl_1"],
		});
		expect(
			getNativeDb()
				.prepare(
					"select count(*) as count from tweet_account_edges where kind = 'search'",
				)
				.get(),
		).toEqual({ count: 1 });
	});

	it("caps bird results and reuses xurl cache entries", async () => {
		mocks.searchTweetsViaBird.mockResolvedValue(
			payload(["tweet_bird_1", "tweet_bird_2"]),
		);
		mocks.searchRecentTweets.mockResolvedValue(payload(["tweet_xurl_cached"]));
		const { syncTweetSearch } = await import("./tweet-search-live");

		const bird = await syncTweetSearch({
			query: "local-first",
			mode: "bird",
			refresh: true,
			limit: 1,
			maxPages: 3,
		});
		expect(bird).toMatchObject({
			ok: true,
			source: "bird",
			count: 1,
			tweetIds: ["tweet_bird_1"],
		});

		const firstXurl = await syncTweetSearch({
			query: "cached",
			mode: "xurl",
			refresh: true,
			limit: 10,
			cacheTtlMs: -1,
		});
		const cachedXurl = await syncTweetSearch({
			query: "cached",
			mode: "xurl",
			limit: 10,
			cacheTtlMs: Number.NaN,
		});

		expect(firstXurl).toMatchObject({ ok: true, source: "xurl" });
		expect(cachedXurl).toMatchObject({
			ok: true,
			source: "cache",
			tweetIds: ["tweet_xurl_cached"],
		});
		expect(mocks.searchRecentTweets).toHaveBeenCalledTimes(1);
	});

	it("uses a fresh search cache without hitting live transports", async () => {
		mocks.searchTweetsViaBird.mockResolvedValue(payload(["tweet_cached_1"]));
		const { syncTweetSearch } = await import("./tweet-search-live");
		const options = {
			query: "local-first",
			mode: "bird" as const,
			limit: 100,
		};

		await syncTweetSearch({ ...options, refresh: true });
		const cached = await syncTweetSearch(options);

		expect(cached).toMatchObject({
			ok: true,
			source: "cache",
			count: 1,
			tweetIds: ["tweet_cached_1"],
		});
		expect(mocks.searchTweetsViaBird).toHaveBeenCalledTimes(1);
	});
});

describe("Pass 12 live search input contracts", () => {
	it.each(
		(["limit", "maxPages"] as const).flatMap((option) =>
			[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((value) => ({
				option,
				value,
			})),
		),
	)(
		"rejects $option=$value through Effect failure before transport",
		async ({ option, value }) => {
			const { syncTweetSearchEffect } = await import("./tweet-search-live");
			const result = await Effect.runPromise(
				Effect.either(
					syncTweetSearchEffect({
						query: "test",
						mode: "local",
						[option]: value,
					}),
				),
			);
			expect(Either.isLeft(result)).toBe(true);
			expect(Either.isLeft(result) ? result.left.message : undefined).toContain(
				option === "limit" ? "--limit" : "--max-pages",
			);
			expect(mocks.searchTweetsViaBird).not.toHaveBeenCalled();
			expect(mocks.searchRecentTweets).not.toHaveBeenCalled();
		},
	);

	it.each(["bogus", "", "BIRD"])(
		"rejects unsupported mode %s instead of running auto",
		async (mode) => {
			const { syncTweetSearchEffect } = await import("./tweet-search-live");
			mocks.searchTweetsViaBird.mockResolvedValue(payload([]));
			mocks.searchRecentTweets.mockResolvedValue(payload([]));
			const result = await Effect.runPromise(
				Effect.either(
					syncTweetSearchEffect({ query: "test", mode: mode as "auto" }),
				),
			);
			expect(Either.isLeft(result)).toBe(true);
			expect(Either.isLeft(result) ? result.left.message : undefined).toContain(
				"--mode",
			);
			expect(mocks.searchTweetsViaBird).not.toHaveBeenCalled();
			expect(mocks.searchRecentTweets).not.toHaveBeenCalled();
		},
	);

	it.each([
		"2026-02-30",
		"2025-02-29",
		"2026-04-31T12:00:00Z",
		"2026-01-01 junk",
		"2026-01-01T24:00:00Z",
		"01/02/2026",
	])("rejects invalid/non-ISO date %s for both bounds", async (date) => {
		const { syncTweetSearchEffect } = await import("./tweet-search-live");
		for (const option of ["since", "until"] as const) {
			const result = await Effect.runPromise(
				Effect.either(
					syncTweetSearchEffect({
						query: "test",
						mode: "local",
						[option]: date,
					}),
				),
			);
			expect(Either.isLeft(result)).toBe(true);
			expect(Either.isLeft(result) ? result.left.message : undefined).toContain(
				"--" + option,
			);
		}
	});

	it("rejects reversed normalized date bounds", async () => {
		const { syncTweetSearchEffect } = await import("./tweet-search-live");
		const result = await Effect.runPromise(
			Effect.either(
				syncTweetSearchEffect({
					query: "test",
					mode: "local",
					since: "2026-01-01T00:30:00-02:00",
					until: "2026-01-01T01:00:00Z",
				}),
			),
		);
		expect(Either.isLeft(result)).toBe(true);
		expect(Either.isLeft(result) ? result.left.message : undefined).toContain(
			"--since",
		);
	});

	it.each([
		["2024-02-29", "2024-02-29"],
		["2026-01-01T01:00:00+02:00", "2026-01-01T00:00:00Z"],
		["2026-01-01T00:00:00.123Z", "2026-01-01T00:00:00.124Z"],
	])(
		"accepts valid calendar and normalized bounds %s / %s",
		async (since, until) => {
			const { syncTweetSearch } = await import("./tweet-search-live");
			await expect(
				syncTweetSearch({
					query: "test",
					mode: "local",
					since,
					until,
					limit: 1,
					maxPages: 1,
				}),
			).resolves.toMatchObject({ ok: true });
		},
	);
});
