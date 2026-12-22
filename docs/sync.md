---
title: Sync
description: "Sync authored tweets, Lists, likes, bookmarks, home timeline, mentions, and mention threads into local SQLite via xurl or bird."
---

# Sync

Tweet ingestion reconciles each unique author once within a payload, including
referenced posts. The cache is discarded with the transaction, so later payloads
still update profile identity, metadata, and history normally.

`birdclaw sync` mirrors the live Twitter surfaces you actually use into the local SQLite store. Every sync command:

- supports `bird` and `xurl` on each live sync surface, with `transport.preferred` controlling eligible auto choices
- writes into the same canonical tables that archive import uses
- refreshes the FTS5 index incrementally
- saves cursors so the next run resumes where the last one stopped
- caches results on cache-backed surfaces so repeat reads do not keep spending the API budget

On a fresh database, import your X archive before the first live sync. The archive establishes real account identity; transport authentication alone does not perform that binding, and `init --demo` contains only synthetic sample data.

## Web auto-sync

The Home and Mentions lanes keep manual sync as the default and offer an opt-in `Auto sync` control. The interval is stored per sync kind and account in local browser storage, with choices from 5 minutes to 1 hour. Runs use the same `/api/sync` job path as the manual button, never overlap, skip while the page is hidden, show the latest result, and back off exponentially after failures.

Web auto-sync runs only while the page is mounted. For durable unattended refresh with lock files and audit logs, use [`birdclaw jobs`](jobs.md).

## Common flags

Most `sync *` commands accept:

- `--mode auto|xurl|bird` — transport selection; `auto` uses `transport.preferred` from config, or the command's usual order, and falls back when possible
- `--limit <n>` — page size in `xurl` mode, total in single-page modes
- `--all` — keep paginating through likes, bookmarks or mention threads
- `--max-pages <n>` — cap a paged scan. On likes and bookmarks this also enables pagination
- `--pagination-token <token>` — on `sync likes` and `sync bookmarks` in `xurl` mode, resume from a previous response's `payload.meta.next_token`
- `--early-stop` — on `sync likes` and `sync bookmarks`, stop paging once a fetched page is 100% already local (dedupe saturation); without `--all` or `--max-pages`, caps at 10 pages
- `--refresh` — bypass the cache and force a live fetch
- `--cache-ttl <seconds>` — tune freshness without forcing a full refresh
- `--since-id <id>` — fetch authored tweets or mentions newer than this tweet ID
- `--json` — stable machine-readable output

`sync authored` is intentionally narrower: `--mode auto|bird|xurl`, `--limit`, `--max-pages`, `--since-id`, `--until-id`, `--account`, and `--json`.

## sync authored

Mirror the authenticated user's authored posts through `xurl` or Bird search (`from:<handle> include:nativeretweets`, including replies). Auto mode tries the configured preferred transport first, defaulting to xurl, and falls back when the first read fails. Retweets are included and stored with their X `referenced_tweets` marker intact. The command resumes from a stored `since_id`; it does not audit old rows or detect deletes.

On a first run with no authored cursor, Birdclaw seeds `since_id` from the newest local archive-backed tweet authored by that account when one exists. Fresh installs with no local baseline full-scan from X and print a stderr cost hint. Pass `--since-id <id>` to override the archive seed deliberately.

```bash
birdclaw sync authored --mode xurl --limit 100 --json
birdclaw sync authored --account acct_primary --mode xurl --limit 100 --json
```

```bash
birdclaw sync authored --mode bird --max-pages 5 --json
```

Bird uses X's retrievable search window, which can be less complete than the API
user timeline. Each Bird invocation fetches one search page (Bird controls its page
size); `--max-pages` bounds the number of invocations. Both transports keep separate,
account-scoped continuation cursors and only advance `since_id` after the scan
completes. `--until-id` backfills leave the forward watermark unchanged.

Authored tweets land in the canonical `tweets` table and get an `authored` account edge, so shared tweets can also remain home, mention, liked, or bookmarked rows for the same or another account.

## sync likes

Mirror the authenticated user's Likes feed:

```bash
birdclaw sync likes --mode auto --limit 100 --refresh --json
birdclaw sync likes --mode bird --all --max-pages 5 --refresh --json
birdclaw sync likes --mode auto --limit 100 --max-pages 5 --early-stop --refresh --json
birdclaw sync likes --mode xurl --limit 100 --max-pages 70 --pagination-token "$NEXT_TOKEN" --refresh --json
```

Liked tweets land in the same `tweets` table as archive imports and can be queried with `birdclaw search tweets --liked`.

`--early-stop` halts pagination as soon as one fetched page is 100% already in the local store. Pair it with `--max-pages` on a cron loop: the first run after a long absence walks back as far as `--max-pages` allows, every subsequent run stops at the first saturated page and spends one X API page read instead of `--max-pages` of them. If neither `--all` nor `--max-pages` is present, Birdclaw applies a 10-page cap.

For a bounded backfill, copy `payload.meta.next_token` from one run into `--pagination-token` on the next. The token is an opaque X cursor and starts the first request at that point; the new response carries the following token. Use `--mode xurl` explicitly when resuming.

## sync bookmarks

Mirror Bookmarks:

```bash
birdclaw sync bookmarks --mode auto --limit 100 --refresh --json
birdclaw sync bookmarks --mode bird --all --max-pages 5 --limit 100 --refresh --json
birdclaw sync bookmarks --mode auto --limit 100 --max-pages 5 --early-stop --refresh --json
birdclaw sync bookmarks --mode xurl --limit 100 --max-pages 70 --pagination-token "$NEXT_TOKEN" --refresh --json
```

Bookmarks are queried via `birdclaw search tweets --bookmarked` and drive the [research](research.md) workflow.

`--early-stop` behaves the same way as on `sync likes`: stop paging when a full page is already locally known. Recommended default for any scheduled bookmark sync against a stable account.

## sync timeline

Pull the chronological Following timeline through `auto` (configured preference first, xurl first when unset), or select `--mode xurl` explicitly:

```bash
birdclaw sync timeline --limit 100 --refresh --json
```

`sync timeline` defaults to the chronological feed, not the algorithmic For You. The home timeline is stored in the same `tweets` table so search, filters, and the web UI's `Home` lane all see one set of rows.

## sync lists

Read owned X Lists and bounded membership pages through the configured preferred transport (Bird first when unset), with fallback in `auto` mode:

```bash
birdclaw sync lists --mode auto --json
birdclaw sync lists --mode bird --max-lists 20 --member-limit 100 --max-member-pages 3 --delay-ms 1500 --json
```

Safe defaults are 20 Lists, 20 members per List, one membership page, and a 1,000 ms delay between Lists. Widen the scan only with `--max-member-pages`; there is no unbounded paging flag. Each stored List reports source, List and member sync timestamps, member/page counts, the rate-limit parameters used, and membership state:

- `complete` — the transport returned an exhausted cursor; missing members may be ended
- `inferred` — returned count matches metadata or a short cursorless page; unseen members are preserved
- `partial` — a next cursor or page cap remains; unseen members are preserved
- `error` — latest membership attempt failed; existing edges remain

`birdclaw lists list --json` and `birdclaw lists members <name> --json` inspect only local state. List sync is read-only and never creates or mutates X Lists.

## sync mentions

Mirror the authenticated user's mentions feed into local SQLite. This is the cron-friendly ingest path that populates `kind='mention'` rows the rest of the pipeline expects:

```bash
birdclaw sync mentions --mode xurl --limit 100 --max-pages 3 --refresh --json
birdclaw sync mentions --mode bird --limit 50 --json
```

Use `--latest` for current mentions while a historical scan is still pending,
then `--resume` to consume saved continuation pages without losing that history:

```bash
birdclaw sync mentions --mode xurl --latest --limit 100 --max-pages 1 --json
birdclaw sync mentions --mode xurl --resume --limit 100 --max-pages 1 --json
```

`--latest` always makes a live newest-page read, independently of existing
pagination cursors. It preserves any remaining pages for `--resume`, which
prioritizes pending explicit scans before the older automatic scan. With no
pending cursor, `--resume` starts the next incremental scan. Account and page-size
boundaries remain isolated. The default command retains its existing automatic
cursor behavior.

The flags are mutually exclusive and cannot be combined with `--since-id` or
`--start-time`. Explicit `bird` mode supports `--latest`, but resumable pagination
requires `xurl`. The JSON result includes `intent`, `position` (`head` or
`continuation`), and `checkedAt`; `partial` continues to describe remaining pages,
not whether the newest page was checked. A cached default read retains the cache
timestamp instead of claiming a new live check. Web and scheduled account mention
refreshes use the newest-page intent.

Flags:

- `--account <accountId>` — pick the account when multiple are configured
- `--mode auto|bird|xurl` — transport; defaults to `auto`
- `--limit <n>` — page size
- `--max-pages <n>` — cap a paged scan; partial truncation exits with code `5`
- `--since-id <id>` — explicitly fetch mentions newer than a known tweet ID
- `--start-time <iso>` — backfill mentions from an explicit UTC timestamp
- `--refresh` — bypass the live-cache freshness window
- `--cache-ttl <seconds>` — tune the live-cache freshness window (default `120`)

On a first xurl run without `--since-id` or `--start-time`, Birdclaw seeds `since_id` from the newest archive/legacy mention row for that account so archive-backed stores do not re-fetch old mentions. Live-only mention edges are not used as a baseline because they may be partial. Use `--start-time` for deliberate historical backfills; an explicit `--since-id` always wins.

`sync mentions` and [`mentions export`](mentions.md) are now distinct: `sync mentions` is the ingest, `mentions export` is the DB-backed export-to-script view. Run `sync mentions` first, then [`sync mention-threads`](#sync-mention-threads) to backfill parent/root conversation context.

## sync mention-threads

Fetch conversation context for recent mentions through `bird` or `xurl`:

```bash
birdclaw sync mention-threads --mode bird --limit 30 --delay-ms 1500 --timeout-ms 15000 --json
birdclaw sync mention-threads --mode xurl --limit 30 --json
```

Flags:

- `--mode auto|bird|xurl` — transport; defaults to `auto`
- `--delay-ms <ms>` — delay between thread fetches; raise this when X starts rate-limiting (bird mode)
- `--timeout-ms <ms>` — per-thread network timeout
- `--all`, `--max-pages <n>` — paged thread retrieval

This is the gentlest sync command on purpose. It walks back up the reply chain so the web UI can render quoted ancestors without a separate live call later.

The `xurl` mode is for users who do not have the `bird` CLI installed. It uses `/2/tweets/search/recent` keyed on `conversation_id`, with a 12-hop parent-walk fallback for threads outside the 7-day search window. Output carries a `generalReadTweets` cost counter so cron runs can budget against the X API rate limit.

Prerequisite: run [`sync mentions`](#sync-mentions) first so the recent mention rows exist locally; `sync mention-threads` walks those rows.

## sync followers / following

Followers and following are first-class entities with append-only history. Both syncs record current state plus a `follow_events` row for every change.

```bash
birdclaw sync followers --json
birdclaw sync following --json
birdclaw sync followers --yes --json
birdclaw sync following --yes --json
```

The first two commands are dry runs. Live fetches require `--yes`; pass `--refresh` only when you intentionally want to bypass the 24-hour follow-graph cache. `auto` uses the configured preference, defaulting to `bird` for followers/following because the browser-cookie GraphQL path works when OAuth2 follow reads are unavailable.

After the first run, `birdclaw graph events` shows the diff log and `birdclaw graph mutuals` lists current mutuals.

## Sync multiple collections

Use [`jobs sync-account`](jobs.md#jobs-sync-account) to refresh selected collections together. This example requests at most one page each for the home timeline and bookmarks through xurl. It can spend X API credits.

```bash
birdclaw jobs sync-account --steps timeline,bookmarks --mode xurl --limit 100 --max-pages 1 --json
```

Check the result for each step before retrying. Refresh [followers and following](#sync-followers-following) separately. Both commands preview the work until you pass `--yes`.

## DMs sync

DMs sit on a separate command. The default `auto` mode honors `transport.preferred` and supports account-scoped xurl reads and native cookie-backed `web` access. Native web access preserves message-request state without bird; xurl can import recent OAuth2 DM events for accepted conversations:

```bash
birdclaw dms sync --limit 50 --refresh --json
birdclaw dms sync --mode auto --limit 50 --refresh --json
birdclaw dms sync --mode web --inbox requests --limit 50 --refresh --json
birdclaw dms list --refresh --limit 10 --json
```

See [DMs](dms.md) for the full triage workflow.

## Mentions

`sync mentions` is the canonical ingest path. `mentions export` is the DB-backed export-to-script view that reads what `sync mentions` wrote. See [Mentions](mentions.md) for the full pipeline.

## Caching model

Every cached live mode (`--mode bird` or `--mode xurl`) stores the response in SQLite alongside the canonical normalized rows. Subsequent reads return from cache until the TTL elapses or you pass `--refresh`.

Cache rules:

- the canonical store is always the source of truth for filters and search
- the response cache is what `--mode xurl` returns for `xurl`-shape compatibility
- `--refresh` purges the response cache for that surface and refetches
- `--cache-ttl <seconds>` overrides the default freshness window
- write commands invalidate any read cache that overlaps the write

This is what lets `birdclaw mentions export --mode xurl` mirror the `xurl mentions` JSON shape without re-hitting the live API every time.

## Exit codes

- `0` — success
- `1` — sync failed, including a missing xurl executable for timeline or bookmarks
- `2` — CLI usage error, such as an unknown flag
- `4` — authored sync could not use the selected transport or resolve its account
- `5` — partial sync. Check the command's result for continuation details. For a saved mentions scan, use `sync mentions --resume`

See also: [CLI reference for sync](cli.md#sync) for the canonical flag list.
