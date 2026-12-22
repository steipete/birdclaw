---
title: Search
description: "FTS5 search across archived and live-synced tweets and DMs."
---

# Search

birdclaw indexes every tweet and DM in SQLite FTS5. Search runs locally, returns instantly, and works offline.

Local `search tweets`, `search dms`, and `whois` require `--limit` to resolve to a non-negative safe integer. Zero and numeric spellings such as `+1`, `1e3`, and `0x10` remain accepted. Invalid values return a structured error and exit 1 before archive reads. `search links` retains its existing limit coercion.

## Search tweets

```bash
birdclaw search tweets "local-first" --json
birdclaw search tweets "sync engine" --limit 20 --json
```

Every result includes a snippet of the matching FTS5 fragment plus author, timestamp, canonical URL, reply state, and (for live-synced rows) cache freshness.

### Date windows

```bash
birdclaw search tweets --since 2020-01-01 --until 2021-01-01 --limit 200 --json
```

Use ISO dates or UTC timestamps. The window includes `--since` and excludes `--until`. Birdclaw compares these bounds against stored timestamps without converting tweet IDs.

### Quality filters

```bash
birdclaw search tweets --originals-only --hide-low-quality --limit 500 --json
```

- `--originals-only` — exclude tweets whose text starts with `@`
- `--hide-low-quality` — apply the heuristic low-signal filter (mass replies, generic praise patterns, pure emoji, link-only spam)

The same heuristic feeds the [Inbox](inbox.md) low-signal flag.

### Collection filters

```bash
birdclaw search tweets --liked --limit 20 --json
birdclaw search tweets --bookmarked --limit 20 --json
birdclaw search tweets --bookmarked --hide-low-quality --since 2024-01-01 --limit 50 --json
```

`--liked` and `--bookmarked` work uniformly across archive imports and live syncs because both feed the same canonical `tweets` table plus a collection edge.

### List membership filters

```bash
birdclaw search tweets "sqlite" --list Builders --limit 50 --json
birdclaw search tweets "local-first" --list-id 1234567890 --json
```

`--list` matches a cached List name case-insensitively; ambiguous names fail and print the candidate ids. `--list-id` is exact. Both filters are offline: run `birdclaw sync lists` explicitly to refresh membership. `partial` or `inferred` membership remains searchable, but it may omit accounts not reached by the bounded sync.

The CLI rejects empty and whitespace-only `--account`, `--list`, `--list-id`, and `--participant` values. Omit a flag to leave that filter unset or use the configured account.

### Author filter

```bash
birdclaw search tweets "AI" --author @sam --limit 20 --json
birdclaw search tweets "AI from:sam" --limit 20 --json
```

`from:<handle>` and `--author <handle>` match the author's handle case-insensitively. Any remaining terms search the tweet text. Both forms also accept an `@handle`.

Each query supports one author. An explicit `--author` takes precedence over `from:` in the query. The author filter also works with `--liked` and `--bookmarked`.

Nonblank queries that contain no searchable terms return no matches. An explicitly empty author selector, such as `from:@` or `--author "@"`, also returns no matches rather than dropping the filter.

### Full flag list

- `--author <handle>`
- `--account <accountId>`
- `--list <name>` / `--list-id <id>`
- `--since <date>` / `--until <date>`
- `--originals-only`
- `--hide-low-quality`
- `--liked` / `--bookmarked`
- `--limit <n>`
- `--json` for machine-readable output

## Search DMs

```bash
birdclaw search dms "prototype" --json
birdclaw search dms "layout" --min-followers 1000 --min-influence-score 120 --sort followers --json
birdclaw search dms "blacksmith" --context 4 --resolve-profiles --expand-urls --no-xurl-fallback --json
```

DM-specific filters layer follower-count and influence on top of FTS5:

- `--account <username-or-id>` — overrides `accounts.default`; without either selector, search spans accounts
- `--participant <handle-or-id>`
- `--min-followers <n>` / `--max-followers <n>`
- `--min-influence-score <n>` / `--max-influence-score <n>`
- `--sort recent|followers`
- `--context <n>`
- `--resolve-profiles`
- `--expand-urls`
- `--refresh-profile-cache` / `--refresh-url-cache`
- `--no-xurl-fallback`
- `--replied` / `--unreplied`
- `--limit <n>`

Influence is a derived score that starts with follower count and combines verified status, prior interaction, and ratio signals. It is not authoritative — use it to bucket noisy inboxes, not to rank conversations you already care about.

Use `birdclaw whois <query>` when the task is identity-oriented rather than
pure search. It ranks candidate DM threads with evidence, optional tweet matches,
cached profile resolution, first-class profile affiliation metadata, profile
bio/profile URL signals, profile-change snapshots, extracted bio entities, and
cached URL expansion. In JSON, inspect `profileEvidence` for typed reasons such
as `affiliation`, `bio_handle`, `bio_domain`, `profile_history`,
`profile_url`, and `expanded_url`.

In a read-only archive deployment, `whois` uses existing profile and identity-index data without live profile resolution, URL expansion, or index writes. Prepare the index in a writable archive before serving it read-only.

`whois` interprets query shape before ranking. A handle-like query such as
`@github` prefers handle, affiliation, and bio-entity evidence; a domain query
such as `github.com` prefers profile and expanded URL evidence; a fuzzy people
query such as `github guy` prefers current affiliation, bio handle/company, and
profile-history evidence. Human output is grouped into likely affiliated,
ecosystem, profile/link, DM-context, and other buckets.

Use the identity filters when domain-only matches would be noisy:

```bash
birdclaw whois "github guy" --current-affiliation github --exclude-domain-only
birdclaw whois github --affiliation github --no-xurl-fallback --json
```

## Discuss Search Results

```bash
birdclaw discuss "local-first" --mode bird
birdclaw discuss "sync engine" --question "what changed over time?"
birdclaw discuss "prototype" --include-dms --limit 500 --max-pages 5 --json
```

`birdclaw discuss` runs live keyword search through `bird` first, falls back to
`xurl` in `auto` mode, stores matched tweets as local `search` rows/edges, then
streams an OpenAI Markdown summary and discussion over that context. It uses the
same Responses API defaults as `birdclaw digest`: `gpt-5.5`, medium reasoning,
priority service tier, and a local context cache. DMs are excluded unless
`--include-dms` is set. Use `--mode local` to discuss only previously stored
matches.

Xurl search saves each page before requesting the next. When a later request
fails, for example because X API credits ran out, the error names the pagination
token of the failed page. Rerun the same query and time bounds with
`--mode xurl --pagination-token <token>` to continue from that page instead of
paying for earlier pages again, then use `--mode local` to discuss every
retained match.

## Snippets

FTS5 snippets are returned with `<mark>` boundaries pre-rendered for the web UI. The CLI prints them as plain text in human mode and as `snippet`/`snippetHtml` fields in `--json` mode.

## Performance

The FTS5 index is incremental. Sync and import runs update it as rows land. If the index ever drifts:

```bash
birdclaw db vacuum --json
```

`db vacuum` reclaims space, recomputes FTS5 shadow tables, and reports before/after sizes. It's safe to run any time the database is not actively being written to.

## See also

- [Mentions](mentions.md) — agent-friendly mention export with cached live modes
- [DMs](dms.md) — list/sync/triage flows
- [Inbox](inbox.md) — heuristic + OpenAI ranked queue
