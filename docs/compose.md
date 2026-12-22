---
title: Compose & Reply
description: "Post tweets, reply to tweets, and reply to DMs from the CLI or web app."
---

# Compose & Reply

Three verbs cover everything you can publish: `post`, `reply`, and `dm`.

```bash
birdclaw compose post "Ship local software."
birdclaw compose reply tweet_004 "On it."
birdclaw compose dm dm_003 "Send it over."
```

All three publish through xurl; they do not require Bird or use the moderation transport preference. A failed live publish does not insert a sent-message or tweet row into SQLite.

## compose post

Post a new tweet on the active account.

```bash
birdclaw compose post "Ship local software."
birdclaw compose post --account acct_primary "Multi-account post."
```

Use `--account <username>` to select a username or stored account ID. For a reply, use `compose reply`. There is no preview flag. Running the command with live writes enabled attempts to publish.

## compose reply

Reply to an existing tweet by ID.

```bash
birdclaw compose reply 1891234567890 "On it."
birdclaw compose reply tweet_004 "Already shipped."
```

Use the numeric X tweet ID for a live reply. Birdclaw passes the argument directly to xurl. IDs such as `tweet_004` belong to the local demo.

## compose dm

Reply within an existing DM conversation by conversation ID.

```bash
birdclaw compose dm dm_003 "Send it over."
birdclaw compose dm dm_004 --account acct_primary "Sounds good."
```

`compose dm` resolves the conversation, sends through xurl, and merges the sent message back into the local DM tables. The authenticated xurl account needs DM write permission.

All compose commands accept `--account`. For DMs, the selected account must own the local conversation. Set `accounts.default` in `config.json` for a recurring choice.

## Disabling live writes

Set `BIRDCLAW_DISABLE_LIVE_WRITES=1` to prevent compose commands from publishing. A command that reaches the disabled transport fails with `live writes disabled` and does not save a sent row. See [Configuration](configuration.md#disabling-live-writes).

```bash
BIRDCLAW_DISABLE_LIVE_WRITES=1 birdclaw serve
```

## Web UI

The web app's `Home`, `Mentions`, and `DMs` lanes share the same compose backend. Save unfinished text before closing the tab.

## Exit codes

- `0` — published
- `1` — account, transport or other runtime failure
- `2` — invalid usage, such as a missing argument

## See also

- [Configuration](configuration.md) — transport precedence and `BIRDCLAW_DISABLE_LIVE_WRITES`
- [Mentions](mentions.md) — pull a unreplied queue, then reply
- [DMs](dms.md) — DM triage flow
