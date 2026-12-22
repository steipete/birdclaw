---
title: Jobs
description: "Scheduler-friendly bookmark sync with launchd integration, audit logs, and lock files."
---

# Jobs

`birdclaw jobs` is the scheduler-friendly subset of sync: short defaults, JSONL audit logs, lock files to prevent overlap, and launchd installers for macOS.

Sync jobs and both LaunchAgent installers accept `--mode auto`, `--mode bird`, or `--mode xurl`. An invalid mode stops the command before a sync starts or a plist is written.

Both LaunchAgent installers accept `--interval-seconds <seconds>` as a positive safe integer. Zero, negative, fractional, non-numeric, and unsafe values exit nonzero before writing a plist. Existing numeric spellings such as `1e3` (1,000 seconds) and `0x10` (16 seconds) remain accepted.

## `jobs sync-account`

```bash
birdclaw --json jobs sync-account --account acct_openclaw --mode xurl --limit 100 --max-pages 3 --refresh
```

What it does:

- refreshes home timeline, mentions, mention threads, likes, bookmarks, and DMs for one account
- works without Bird: `--mode xurl` covers every step; `auto` retains available fallbacks, and mention threads always use xurl
- default-account `auto` DM sync uses native web access when `AUTH_TOKEN` and `CT0` are configured, preserving message-request state without Bird
- appends one JSONL audit entry per run to `~/.birdclaw/audit/account-sync.jsonl`
- records each step independently so one rate-limited surface does not hide the others
- runs backup auto-sync after the scheduled refresh when enabled

Install the LaunchAgent:

```bash
birdclaw --json jobs install-account-launchd --account acct_openclaw --mode xurl --program /opt/homebrew/bin/birdclaw
```

The default interval is 1,800 seconds (30 minutes). Use `--steps timeline,mentions,dms` for a narrower job, or `--env-path ~/.config/birdclaw/account.env` when launchd needs native web or legacy Bird cookies. Pass `--allow-bird-account` only when the sourced cookies match `--account`; it permits optional Bird fallback and never forces Bird in `auto` mode. Without it, explicitly selected non-default accounts use xurl in `auto` mode and refuse explicit Bird steps. To schedule native request sync for another account, invoke `birdclaw dms sync --account <account> --mode web --inbox requests` directly; the native transport verifies cookie identity before reading.

## `jobs sync-bookmarks`

```bash
birdclaw --json jobs sync-bookmarks --mode auto --limit 100 --max-pages 5 --refresh
```

What it does:

- runs a live bookmark refresh with scheduler-friendly defaults
- appends one JSONL audit entry per run
- exits non-zero when the sync failed, so a scheduler can detect and retry
- uses `~/.birdclaw/locks/bookmarks-sync.lock` to skip overlapping runs (records `already-running` instead of crashing)

Audit entries include:

- host
- start / end timestamps and duration
- before / after bookmark counts
- transport source (`xurl` / `bird`)
- fetched count
- backup-sync result (when `backup.autoSync` is enabled)
- error message on failure

The default audit log path:

```text
~/.birdclaw/audit/bookmarks-sync.jsonl
```

Inspect recent runs:

```bash
tail -n 5 ~/.birdclaw/audit/bookmarks-sync.jsonl | jq .
```

After a successful refresh, the job runs the normal backup auto-sync path. If `~/.birdclaw/config.json` has `backup.autoSync` enabled, the changed local data is merged into the configured Git backup repo, committed, and pushed. On replicas with `backup.readOnly` enabled, the job only checks for incoming changes. The audit entry records that backup result so scheduled runs are inspectable later.

## `jobs install-bookmarks-launchd`

macOS only. Writes a LaunchAgent plist that runs `jobs sync-bookmarks` every 3 hours.

```bash
birdclaw --json jobs install-bookmarks-launchd --program /opt/homebrew/bin/birdclaw
```

A source checkout can pin both the runtime and program in the plist instead of relying on launchd's limited `PATH`:

```bash
BUN=$(./scripts/install-bun-canary.sh)
./scripts/bun-canary.sh bin/birdclaw.mjs --json jobs install-bookmarks-launchd \
  --runtime "$BUN" \
  --runtime-arg=--no-env-file \
  --program "$PWD/bin/birdclaw.mjs"
```

What it writes:

- `~/Library/LaunchAgents/com.steipete.birdclaw.bookmarks-sync.plist`
- runs at load, then every 10,800 seconds (3 hours)
- writes audit log to `~/.birdclaw/audit/bookmarks-sync.jsonl`
- writes stdout/stderr to `~/.birdclaw/logs/bookmarks-sync.*.log`
- uses `launchctl load -w` unless `--no-load` is passed

Flags:

- `--program <path>` — `birdclaw` executable, or an absolute source launcher when `--runtime` is set
- `--runtime <absolute-path>` — invoke `--program` through this exact runtime rather than its shebang
- `--runtime-arg <value>` — repeatable runtime argument; Bun source jobs should pass `--runtime-arg=--no-env-file`
- `--env-path <path>` — source an export-only shell env file inside the scheduled process
- `--no-load` — write the plist but do not load it; useful when you want to inspect first
- `--all` — fetch every retrievable page each run unless an explicit `--max-pages` caps it; without either option, the default cap is 5 pages

### Env files for launchd

When `bird` is the active transport for bookmarks, it usually needs `AUTH_TOKEN` and `CT0` cookies that come from a logged-in browser session. launchd does not see your interactive shell environment, so the scheduled process will fail unless you provide them.

The recommended pattern:

```bash
mkdir -p ~/.config/bird
chmod 700 ~/.config/bird
cat > ~/.config/bird/env.sh <<'SH'
export AUTH_TOKEN="..."
export CT0="..."
SH
chmod 600 ~/.config/bird/env.sh

birdclaw --json jobs install-bookmarks-launchd \
  --program /opt/homebrew/bin/birdclaw \
  --env-path ~/.config/bird/env.sh
```

The plist sources that file inside the scheduled process. The cookies stay on your machine, in your home directory, with mode `0600`. They are never written into the plist itself.

## Useful checks

After install:

```bash
launchctl print gui/$(id -u)/com.steipete.birdclaw.bookmarks-sync
launchctl kickstart -k gui/$(id -u)/com.steipete.birdclaw.bookmarks-sync
tail -n 1 ~/.birdclaw/audit/bookmarks-sync.jsonl | jq .
```

`kickstart -k` re-runs the job immediately, which is the fastest way to confirm cookies and config work end-to-end.

## Uninstall

```bash
launchctl bootout gui/$(id -u)/com.steipete.birdclaw.bookmarks-sync
rm ~/Library/LaunchAgents/com.steipete.birdclaw.bookmarks-sync.plist
```

The audit log and lock file are kept by design — remove them by hand if you really want them gone.

## Linux scheduling

Linux is not yet a first-class target for `jobs install-*`. For now, run `jobs sync-bookmarks` from `cron` or a `systemd` user timer. The audit/lock semantics are platform-agnostic.

Example crontab:

```text
0 */3 * * * /usr/local/bin/birdclaw --json jobs sync-bookmarks --mode auto --max-pages 5 --refresh >> ~/.birdclaw/logs/cron.log 2>&1
```

## See also

- [Sync](sync.md) — manual sync flow with the same flags
- [Backup](backup.md) — the backup auto-sync path that runs after each scheduled bookmark refresh
- [Configuration](configuration.md) — `backup.autoSync` and `BIRDCLAW_BACKUP_AUTO_SYNC`
