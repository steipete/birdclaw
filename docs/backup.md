---
title: Backup
description: "Export, sync, and validate Git-friendly JSONL backups of your local SQLite store."
---

# Backup

birdclaw can write the canonical SQLite store as deterministic JSONL shards that Git can diff and merge. The backup repo is the long-lived, version-controlled record; the SQLite file is just a fast local index built from it.

## Layout

**Upgrade every machine sharing a backup to 0.19.0 or newer before any machine starts writing schema 9.** Versions before 0.19.0 cannot read schema 9.

birdclaw 0.19.5 exports schema 8 and can validate and import schema 9. Version 0.19.4 can still read these exports. Birdclaw joins the daily content and observation shards by row identity before applying the existing merge rules. To avoid downgrading a schema 9 checkout, export to a separate directory or use a pull-only replica.

A newer, unsupported manifest stops backup operations with an instruction to upgrade birdclaw. Even `--no-validate` and `--restore` require a supported schema.

```text
.gitattributes
manifest.json
data/accounts.jsonl
data/profiles.jsonl
data/profile_affiliations.jsonl
data/profile_snapshots.jsonl
data/profile_bio_entities.jsonl
data/tweets/YYYY.jsonl
data/tweets/unknown.jsonl
data/tweet_revisions.jsonl
data/tweet_subordinate_tombstones.jsonl
data/collections/likes.jsonl
data/collections/bookmarks.jsonl
data/dms/conversations.jsonl
data/dms/YYYY.jsonl
data/moderation/blocks.jsonl
data/moderation/mutes.jsonl
data/follow_snapshots.jsonl
data/follow_snapshot_members.jsonl
data/follow_edges.jsonl
data/follow_events.jsonl
data/lists/lists.jsonl
data/lists/members.jsonl
data/<logical-shard>.part-NNNN.jsonl
```

Design rules:

- **tweets** are sharded by year for human browsing, partial loads, and yearly analysis
- **DMs** are sharded by year with `conversation_id` in each row, so Git stays fast while preserving conversation membership
- **collection-only tweets** with unknown timestamps go to `data/tweets/unknown.jsonl` instead of pretending they belong to 1970
- **tweet tombstones and revisions** preserve explicit deletions, subordinate media/quote deletion state, and observable edit chains without re-exposing deleted or superseded rows through search
- **likes** and **bookmarks** are stored as collection edges and mirrored into the timeline rows so existing queries keep working
- **profiles** include bio, follower/following counts, profile URL, location, verification type, structured URL entities, and raw profile JSON so the snapshot is meaningful on its own
- **profile affiliations** preserve X badge/highlighted-label organization edges separately from profile rows. When organization aliases collapse, differing active labels remain in member history without advancing the profile observation date
- **profile snapshots** preserve deduplicated profile-history states for identity evidence over time
- **profile bio entities** preserve extracted `@handle`, domain, and company-phrase identity hints, including inactive historical values
- **follow graph** shards preserve followers/following snapshots, snapshot members, current edges, and append-only churn events
- **X Lists** preserve owned-List freshness/completeness metadata and current/ended member edges
- **no SQLite WAL/SHM, FTS shadow tables, or transient live cache rows** ever land in the backup
- **line endings** for hashed JSONL and manifest files stay LF on every platform via the generated `.gitattributes`
- **large logical shards** split deterministically into numbered parts capped at 48 MiB, keeping every Git blob below common hosted-repository limits without Git LFS

The manifest pins per-shard byte counts, row counts, and SHA hashes. Validation walks every shard and verifies they line up.

## `backup export`

Write text shards to a local directory. Validates the manifest by default.

```bash
birdclaw backup export --repo ~/Projects/birdclaw-store --json
birdclaw backup export --repo ~/Projects/birdclaw-store --commit --push
```

Flags:

- `--repo <path>` — target directory (created if missing)
- `--commit` — create a Git commit in the backup repo
- `--push` — implies `--commit` and pushes the backup repo
- `--no-validate` — skip post-export validation (not recommended)

The `data/` directory is fully rewritten on every export. Anything outside `data/` (your README, license, hooks) is left alone.
Logical shards at or below 48 MiB keep their existing filename. Larger shards become files such as `data/profile_snapshots.part-0001.jsonl`; import and validation accept both layouts.

Export streams rows from a single SQLite read snapshot into staging. Other WAL writers can keep committing while the snapshot is open. Their changes appear in the next export. Birdclaw releases the snapshot and requests a passive checkpoint before syncing staged files, validating them and publishing the generation.

Before pushing, Birdclaw checks the destination manifest to avoid overwriting a newer format. Each configured Git push URL must also allow reading its backup branch. If a destination is offline, an explicit export still saves the local commit and reports the failure.

## `backup sync`

The recommended round-trip workflow:

```bash
birdclaw backup sync \
  --repo ~/Projects/backup-birdclaw \
  --remote https://github.com/steipete/backup-birdclaw.git \
  --json
```

What `sync` does:

1. clones / configures the backup Git repo if needed
2. pulls the backup repo before reading
3. merge-imports remote backup rows into local SQLite if the validated generation differs from the one this database last applied
4. exports the local union back into deterministic text shards
5. commits and pushes the backup repo

A successful push or validated import records the manifest in the local database. An explicit `backup import` always imports, even if the hash matches. Sync still checks the checkout, validates the backup, exports local changes and pushes when the schema 8 hash matches. If publication stops before the database records success, the next normal sync runs the full merge. Push-only retries still use their separate receipt.

For a changed schema 8 backup, sync can skip identical shards of immutable fetch records and singleton tweet revisions. Revision chains or edges require the complete input. Mutable rows, profile references and schema 9 observation joins use the full merge rules. Identical merged values avoid unnecessary SQLite updates.

Git operations are rooted at the configured `repoPath`. If that directory sits inside another worktree, Birdclaw initializes or uses a separate repository there instead of staging backup files into the enclosing project.

This is what makes birdclaw safe across multiple machines: each machine can sync independently, and the merge step preserves rows that only one side has.

Validation ignores regular files named exactly `.DS_Store` anywhere under `data/`, and Git staging excludes them from backup commits. Other unexpected files, directories, and symlinks (including symlinks named `.DS_Store`) still fail validation.

### Note Tweet compatibility

Note Tweets keep their complete text and matching entities in the existing schema-8 tweet fields. New exports add an optional `note_tweet_json` field so current readers can preserve the full body when a later live payload contains only a preview. The backup schema stays at 8: existing readers can still validate and import these backups.

Older writers omit that optional marker when re-exporting. They retain the full text and entities, but do not provide the new protection against preview-only live updates or the expandable Note Tweet presentation. Use current Birdclaw versions on machines that refresh Note Tweets.

The local SQLite database migrates to version 14 on writable startup. Prepare read-only archive deployments with a writable initialization before serving the updated application. Stop older writer processes before upgrading; all writers must use the current incremental search-index implementation. Map revision counters are derived locally and do not change the portable backup schema, which remains at 8.

## `backup import`

```bash
birdclaw backup import ~/Projects/birdclaw-store --json
```

Validates the backup first (unless `--no-validate`), then merge-imports rows into local SQLite. Local-only rows are preserved by default.

The legacy `profile_me` key belongs to the archive that wrote it. An empty destination accepts the backup. If the incoming rows never reference `profile_me`, or both archives have the same proven owner, Birdclaw applies the usual merge rules. Old contacts and snapshots with conflicting IDs do not block a merge.

Birdclaw checks each archive’s manifest `selfUserId`, default account’s numeric X ID and the raw X ID on `profile_me` itself. Conflicting IDs make that owner unknown. Handles and the account that collected a tweet cannot establish ownership. New schema 8 exports include `selfUserId` when known.

When the owners differ, Birdclaw translates incoming `profile_me` references to `profile_user_<id>`. If both archives call different accounts `primary`, their rows get separate account keys. Explicit numeric IDs and DM direction stay intact.

**A merge into a populated archive stops before writing if the backup uses `profile_me` and either owner is unknown.** A cross-owner merge also stops if an account key collides and either account lacks a numeric ID. Re-export with a current Birdclaw version that knows the account’s X ID, keep the archives separate, or use `--restore` on a disposable copy.

Birdclaw does not repair past attribution errors. For archives merged with earlier versions, [check tweet authors](#check-tweet-authors) before syncing again ([#283](https://github.com/steipete/birdclaw/issues/283)).

`--restore` restores exactly from backup and **deletes local portable rows first**. Use it when you want a known-clean state from the backup, e.g. on a new machine. The older `--replace` spelling remains as a deprecated alias.

When an X handle moves between accounts, a schema 8 merge can fail on the unique profile handle constraint ([#287](https://github.com/steipete/birdclaw/issues/287)). Birdclaw rolls that attempt back and retries once using the dates of matching profile snapshots. A displaced profile keeps an available alternative or gets a stable placeholder. Its tweets stay with its numeric ID. Birdclaw records the backup hash and owner locally after a successful retry to recognize the same backup on later merges. Replay retains existing numeric profiles, even if an intervening merge combined fields from multiple observations. It still checks ownership and imports rows missing from the local archive. Moving a handle during recovery does not give the displaced profile a new observation date. If a later import changed references shared with that backup, replaying it stops rather than undoing those changes. Only the same backup gets this replay protection. A different backup, even one with just one more tweet, uses the normal merge and can change a retained name or bio.

The retry stops if a shared account key has different numeric IDs or only one side has an ID. It also stops if shared message, post, follow or List references differ, even when one side has a missing ID or an unknown author. An unchanged placeholder such as `profile_unknown` can stay on both sides. Conflicting observations and ambiguous alias merges still stop the retry. If the merge still fails, nothing was changed. **Only on a machine that holds a copy**, copy the database first, then run `birdclaw backup import <repo> --restore`. This replaces the local archive and **deletes local-only rows**.

Large imports stage input and identity indexes in a private temporary SQLite file before applying bounded batches in one write transaction. Allow temporary disk space for the incoming data and its indexes. Validation streams each file and uses temporary SQLite storage to match schema 9 observations.

The FTS5 shadow tables for tweets and DMs are rebuilt from the JSONL text after import, so search is immediately available.

The portable database fingerprint is computed after the write transaction commits and streams rows in canonical order inside a read snapshot. Large first imports therefore keep bounded memory, do not hold the SQLite write lock while producing the verification hash, and remain atomically usable even while the fingerprint is being calculated.

Revision topology reconciliation visits only multi-revision or explicitly edge-connected components. Canonical singleton revisions are imported directly instead of each triggering an identical recursive component query and rewrite.

### Check tweet authors

Open a consistent offline copy of the Birdclaw database with `sqlite3 -readonly path/to/copy.sqlite`. Run this query locally. It reads retained timeline, collection and revision payloads and prints only IDs and counts. It can take time and temporary disk space on a large archive.

```sql
WITH payloads(tweet, body) AS (
  SELECT tweet_id, raw_json FROM tweet_account_edges
  UNION ALL SELECT tweet_id, raw_json FROM tweet_collections
  UNION ALL SELECT revision_id, payload_json FROM tweet_revisions
), valid AS (
  SELECT tweet, CASE WHEN json_valid(body) THEN body ELSE '{}' END AS p FROM payloads
), evidence AS (
  SELECT tweet, json_extract(p, '$.author_id') AS author
  FROM valid
  WHERE json_type(p, '$.id') = 'text' AND json_extract(p, '$.id') = tweet
    AND json_type(p, '$.author_id') = 'text'
    AND json_extract(p, '$.author_id') GLOB '[1-9]*'
    AND json_extract(p, '$.author_id') NOT GLOB '*[^0-9]*'
)
SELECT t.id, t.author_profile_id, count(DISTINCT e.author) AS distinct_authors,
       CASE WHEN count(DISTINCT e.author) = 1 THEN min(e.author) END AS payload_author
FROM tweets t JOIN evidence e ON e.tweet = t.id
GROUP BY t.id, t.author_profile_id
HAVING count(DISTINCT e.author) > 1
    OR t.author_profile_id <> ('profile_user_' || min(e.author))
ORDER BY t.id;
```

Each result needs review. A single `payload_author` means the stored profile key differs from the expected `profile_user_<id>`. A legacy key can still identify the right person. Compare the numeric X ID on the original tweet with the profile’s raw ID. Handles can change owners, and the account that fetched a tweet may belong to someone else.

When `distinct_authors` exceeds one, the retained payloads disagree. Leave the row intact. The query skips payloads without an exact string tweet ID and a positive decimal string `author_id`. It cannot detect an error if the evidence is missing or the stored key already matches the payload but the profile itself is wrong. An empty result does not establish that every attribution is correct.

## `backup validate`

```bash
birdclaw backup validate ~/Projects/birdclaw-store --json
```

Checks:

- `manifest.json` is well-formed
- every listed shard exists
- per-shard byte counts match
- per-shard row counts match
- per-shard SHA hashes match
- every JSONL row parses

Exits non-zero on validation failure. Run it in CI before publishing a backup, or after a noisy disk event.

## Auto-sync config

```json
{
	"backup": {
		"repoPath": "/Users/steipete/Projects/backup-birdclaw",
		"remote": "https://github.com/steipete/backup-birdclaw.git",
		"autoSync": true,
		"staleAfterSeconds": 900
	}
}
```

When `autoSync` is enabled:

- CLI read paths pull + merge from Git before returning when the last backup check is older than `staleAfterSeconds`
- web startup and API reads serve the current local SQLite snapshot immediately and request the stale backup check in the background
- stale checks compare the manifest `backupHash` and skip validation/import when the already-applied backup is unchanged
- after a changed backup import, Birdclaw reopens its read pool and requests a passive WAL checkpoint
- on a writable backup, data-changing commands run the same full sync as `backup sync` afterward
- a changed import still uses synchronous SQLite work in the server process, so concurrent requests may briefly pause while that import commits; use a separate scheduled updater when strict isolation is required

### Pull-only replicas

Set `"readOnly": true` inside `backup` on a replica. Automatic checks, including those after local writes, pull and merge when stale. Local research stays in the replica’s SQLite database. The default remains bidirectional.

A replica rejects explicit sync, export to the configured checkout, and all pushes, including retries after a failed push. If a push failed before the replica switched to read-only mode, Birdclaw imports new producer data from a temporary checkout and keeps the pending commit and receipt intact. You can still export a local copy to a directory outside the configured checkout. Use read-only Git credentials as well if other tools must be prevented from pushing.

Set `BIRDCLAW_BACKUP_AUTO_SYNC=0` to disable auto-sync for one process — useful for local debugging.

## Why not commit `birdclaw.sqlite`?

- the FTS5 shadow tables are non-portable and create huge diffs
- WAL / SHM files churn constantly
- transient live response caches are noise
- a SQLite blob is opaque to Git review

Sharded JSONL is the opposite: human-readable, Git-friendly, and reproducible.

## See also

- [Jobs](jobs.md) — scheduled bookmark sync writes a JSONL audit log alongside the backup output
- [CLI reference](cli.md#backup-export) — every flag for every backup subcommand
- [Configuration](configuration.md) — auto-sync env var and config keys
