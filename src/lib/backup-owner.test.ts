// @vitest-environment node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	insertTestAccount,
	insertTestProfile,
	insertTestTweet,
	useTestHome,
} from "../test/test-home";
import {
	exportBackup,
	importBackup,
	getBackupDatabaseFingerprint,
} from "./backup";
import type { Database } from "./sqlite";
import { Effect } from "effect";
import { stageBackupImportEffect, withBackupScratch } from "./backup-input";
import {
	recordProfileSnapshot,
	rekeyProfileSnapshots,
	remapBackupSnapshot,
} from "./profile-history";
import { prepareBackupIdentity } from "./backup-identity";

const home = useTestHome();
const date = "2026-01-01T00:00:00.000Z";
function snapshot(db: Database, id: string) {
	db.prepare(`insert into profile_snapshots (profile_id, snapshot_hash, observed_at, last_seen_at, source, handle, display_name, bio, followers_count, following_count, affiliations_json, raw_json)
		select id, id, ?, ?, 'test', handle, display_name, bio, followers_count, following_count, '[]', raw_json from profiles where id = ?`).run(
		date,
		date,
		id,
	);
}
async function archive(seed: (db: Database) => void) {
	const { db, makeTempDir } = home().switchHome();
	const repoPath = makeTempDir();
	seed(db);
	await exportBackup({ repoPath, db });
	return repoPath;
}
function localWithProvenSelf() {
	const { db } = home().switchHome();
	insertTestAccount(db, { id: "primary", handle: "@me", externalUserId: "1" });
	insertTestProfile(db, {
		id: "profile_me",
		handle: "me",
		rawJson: '{"id":"1"}',
	});
	insertTestTweet(db, { id: "mine", authorProfileId: "profile_me" });
	return db;
}

it.each(["remote", "primary"])(
	"separates imported self references before a local fold (account key %s)",
	async (id) => {
		const remote = (proven: boolean) =>
			archive((db) => {
				insertTestAccount(db, { id, handle: "@remote", externalUserId: "2" });
				insertTestProfile(db, {
					id: "profile_me",
					handle: "remote",
					rawJson: proven ? '{"id":"2"}' : "{}",
				});
				insertTestTweet(db, {
					id: proven ? "newer" : "older",
					authorProfileId: "profile_me",
				});
			});
		const first = await remote(false);
		const second = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@me",
				externalUserId: "1",
			});
			insertTestProfile(db, {
				id: "profile_user_1",
				handle: "me",
				rawJson: '{"id":"1"}',
			});
			snapshot(db, "profile_user_1");
		});
		const last = await remote(true);
		const db = localWithProvenSelf();
		for (const repoPath of [first, second, last]) {
			await importBackup({ repoPath, db });
		}
		expect(
			db.prepare("select id,author_profile_id from tweets order by id").all(),
		).toEqual([
			{ id: "mine", author_profile_id: "profile_user_1" },
			{ id: "newer", author_profile_id: "profile_user_2" },
			{ id: "older", author_profile_id: "profile_user_2" },
		]);
		expect(
			db
				.prepare("select external_user_id from accounts where is_default=1")
				.all(),
		).toEqual([{ external_user_id: "1" }]);
	},
);

it("keeps an explicit list owner and the local unsnapshotted pin", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "remote",
			handle: "@remote",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "remote",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "other",
			rawJson: '{"id":"2"}',
		});
		snapshot(db, "profile_user_2");
		db.exec(
			`insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('remote','list','List','profile_me','1','test','2026','2026')`,
		);
	});
	const db = localWithProvenSelf();
	snapshot(db, "profile_me");
	db.exec(`update profiles set raw_json='{"id":"1","pinned_tweet_id":"pin"}'`);
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select owner_external_user_id from x_lists").get(),
	).toEqual({ owner_external_user_id: "1" });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') as pin from profiles where id in ('profile_me','profile_user_1')",
			)
			.get(),
	).toEqual({ pin: "pin" });
});

it("refuses an unidentified alias before the first write except in a fresh archive", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: null,
		});
		insertTestProfile(db, { id: "profile_me", handle: "me", rawJson: "{}" });
		insertTestTweet(db, { id: "unknown", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	db.exec(
		"create temp trigger no_insert before insert on accounts begin select raise(abort,'wrote too early'); end",
	);
	const before = getBackupDatabaseFingerprint(db);
	const error = await importBackup({ db, repoPath }).then(
		() => "unexpected success",
		(e: Error) => e.message,
	);
	expect(error).toContain(repoPath);
	expect(error).toMatch(
		/numeric X ID.*Export again.*separate.*--restore.*copy/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
	const fresh = home().switchHome().db;
	await importBackup({ db: fresh, repoPath });
	expect(fresh.prepare("select author_profile_id from tweets").get()).toEqual({
		author_profile_id: "profile_me",
	});
	await expect(importBackup({ db: fresh, repoPath })).rejects.toThrow(
		/numeric X ID/,
	);
	await importBackup({ db: fresh, repoPath, mode: "replace" });
});
it("refuses a missing self profile in a nonempty destination without an account", async () => {
	const repoPath = await archive((db) =>
		insertTestTweet(db, { id: "unknown", authorProfileId: "profile_me" }),
	);
	const { db } = home().switchHome();
	insertTestTweet(db, { id: "local", authorProfileId: "other" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/unproven/);
});
it("replays a proven same-owner import without changing the fingerprint", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "source",
			handle: "@renamed",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "renamed",
			rawJson: '{"id":"1"}',
		});
		insertTestTweet(db, { id: "other", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		db.prepare("select distinct author_profile_id from tweets").all(),
	).toEqual([{ author_profile_id: "profile_me" }]);
	expect(db.prepare("select id from accounts").all()).toEqual([
		{ id: "primary" },
	]);
});
it("translates foreign account keys, DM senders and collections without touching media, text or raw payloads", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "first",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
		snapshot(db, "profile_user_1");
		insertTestTweet(db, {
			id: "foreign",
			authorProfileId: "profile_me",
			text: "profile_me",
		});
		insertTestTweet(db, { id: "third", authorProfileId: "legacy" });
		db.exec(`update tweets set media_json='[{"url":"https://example.com/profile_me.jpg","type":"photo"}]' where id='foreign';
		insert into dm_conversations values('chat','primary','legacy','title','accepted','2025',0,0);
		insert into dm_messages values('out','chat','profile_me','profile_me','2025','outbound',0,1);
		insert into dm_messages values('in','chat','legacy','reply','2025','inbound',0,0);
		insert into tweet_collections(account_id,tweet_id,kind,source,raw_json,updated_at) values ('primary','foreign','likes','test','{"id":"foreign","author_id":"2"}','2025'),('primary','third','bookmarks','test','{"id":"third","author_id":"3"}','2025');
		insert into link_occurrences values('dm','out',0,'https://t.co/test','primary','chat','outbound','2025');
		insert into blocks values('primary','profile_me','test','2025');
		insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values ('follow_snapshot_archive_primary_followers','primary','followers','test','complete','2025','2025');
		insert into follow_snapshot_members values('follow_snapshot_archive_primary_followers','profile_me','2',0);`);
	});
	const db = localWithProvenSelf();
	db.exec(`update profiles set raw_json='{"id":"1","pinned_tweet_id":"pin"}'`);
	const original = db
		.prepare("select * from profiles where id='profile_me'")
		.get();
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select * from profiles where id='profile_me'").get(),
	).toEqual(original);
	expect(
		db.prepare("select author_profile_id from tweets where id='mine'").get(),
	).toEqual({ author_profile_id: "profile_me" });
	expect(
		db
			.prepare(
				"select author_profile_id,text,media_json from tweets where id='foreign'",
			)
			.get(),
	).toEqual({
		author_profile_id: "profile_user_2",
		text: "profile_me",
		media_json: '[{"url":"https://example.com/profile_me.jpg","type":"photo"}]',
	});
	expect(
		db.prepare("select author_profile_id from tweets where id='third'").get(),
	).toEqual({ author_profile_id: "profile_user_3" });
	const acct = db
		.prepare("select id from accounts where external_user_id='2'")
		.get() as { id: string };
	expect(acct.id).not.toBe("primary");
	for (const table of [
		"dm_conversations",
		"link_occurrences",
		"tweet_collections",
		"blocks",
		"follow_snapshots",
	])
		expect(
			db.prepare(`select distinct account_id from ${table}`).all(),
		).toEqual([{ account_id: acct.id }]);
	expect(
		db
			.prepare(
				"select sender_profile_id,direction from dm_messages order by id",
			)
			.all(),
	).toEqual([
		{ sender_profile_id: "profile_user_3", direction: "inbound" },
		{ sender_profile_id: "profile_user_2", direction: "outbound" },
	]);
	expect(
		db
			.prepare("select raw_json from tweet_collections where kind='bookmarks'")
			.get(),
	).toEqual({ raw_json: '{"id":"third","author_id":"3"}' });
	expect(
		db
			.prepare("select snapshot_id,profile_id from follow_snapshot_members")
			.get(),
	).toEqual({
		snapshot_id: `follow_snapshot_archive_${acct.id}_followers`,
		profile_id: "profile_user_2",
	});
});
it("rejects a different proven legacy author for an existing tweet", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@other",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "other",
			rawJson: '{"id":"2"}',
		});
		insertTestTweet(db, { id: "older", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "third",
		rawJson: '{"id":"3"}',
	});
	insertTestTweet(db, { id: "older", authorProfileId: "legacy" });
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/different or unproven author/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("routes proven outbound self references per account and never uses a collector as tweet author", async () => {
	const repoPath = await archive((db) => {
		for (const id of ["2", "3"]) {
			insertTestAccount(db, {
				id: "key" + id,
				handle: "@user" + id,
				externalUserId: id,
				isDefault: id === "2" ? 1 : 0,
			});
			insertTestProfile(db, {
				id: "profile_user_" + id,
				handle: "user" + id,
				rawJson: JSON.stringify({ id }),
			});
			db.prepare(
				"insert into dm_conversations values(?,?,?,'title','accepted','2025',0,0)",
			).run("chat" + id, "key" + id, "peer");
			db.prepare(
				"insert into dm_messages values(?,?,'profile_me','test','2025','outbound',1,0)",
			).run("message" + id, "chat" + id);
		}
	});
	const db = localWithProvenSelf();
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select sender_profile_id from dm_messages order by id").all(),
	).toEqual([
		{ sender_profile_id: "profile_user_2" },
		{ sender_profile_id: "profile_user_3" },
	]);
});
it("rejects unscoped self tweets in a multi-account backup even with collection evidence", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "first", handle: "@me", externalUserId: "2" });
		insertTestAccount(db, {
			id: "other",
			handle: "@three",
			externalUserId: "3",
			isDefault: 0,
		});
		insertTestTweet(db, { id: "unknown", authorProfileId: "profile_me" });
		db.exec(
			"insert into tweet_collections(account_id,tweet_id,kind,source,raw_json,updated_at) values ('other','unknown','likes','test','{}','2025')",
		);
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/unproven/);
});
it("refuses contradictory retained tweet evidence without changing the destination", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "remote",
			handle: "@remote",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "remote",
			rawJson: "{}",
		});
		insertTestTweet(db, { id: "bad", authorProfileId: "profile_me" });
		db.exec(
			`insert into tweet_collections(account_id,tweet_id,kind,source,raw_json,updated_at) values ('remote','bad','likes','test','{"id":"bad","author_id":"3"}','2025')`,
		);
	});
	const db = localWithProvenSelf();
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("refuses a shared DM conversation ID across two accounts", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@other",
			externalUserId: "2",
		});
		db.exec(
			"insert into dm_conversations values('shared','primary','peer','title','accepted','2025',0,0)",
		);
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into dm_conversations values('shared','primary','peer','title','accepted','2025',0,0)",
	);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/DM conversation/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("does not authorize a fold through conflicting local proof", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@other",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "other",
			rawJson: '{"id":"2"}',
		});
	});
	const db = localWithProvenSelf();
	db.exec(`update profiles set raw_json='{"id":"2"}'`);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/destination/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("uses a proven local ID when its account key is missing numeric metadata", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		db.exec(
			"insert into dm_conversations values('shared','primary','peer','title','accepted','2025',0,0)",
		);
	});
	const db = localWithProvenSelf();
	db.exec(
		"update accounts set external_user_id=null; insert into dm_conversations values('shared','primary','peer','title','accepted','2025',0,0)",
	);
	await importBackup({ db, repoPath });
	expect(db.prepare("select id,external_user_id from accounts").all()).toEqual([
		{ id: "primary", external_user_id: "1" },
	]);
});

it("folds the same proven owner once when the backup includes both keys", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, { id: "profile_me", handle: "me", rawJson: "{}" });
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "other_name",
			rawJson: '{"id":"1"}',
		});
		insertTestTweet(db, { id: "theirs", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	db.exec("update profiles set raw_json='{}'");
	const first = await importBackup({ db, repoPath });
	expect(
		db.prepare("select distinct author_profile_id from tweets").all(),
	).toEqual([{ author_profile_id: "profile_user_1" }]);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("honors self snapshot vetoes before writing", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { externalUserId: "2" });
		insertTestProfile(db, { id: "profile_me", handle: "two" });
		snapshot(db, "profile_me");
		db.exec(
			`update profile_snapshots set raw_json='{"birdclaw_identity_conflicts":["2"]}'`,
		);
		insertTestTweet(db, { id: "unknown", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/disputed/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("retains the foreign raw-only pin when the numeric profile is a stub", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { externalUserId: "2" });
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2","pinned_tweet_id":"foreign"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "birdclaw_stub_2",
			bio: "",
			rawJson: '{"id":"2"}',
		});
	});
	const db = localWithProvenSelf();
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profiles where id='profile_user_2'",
			)
			.get(),
	).toEqual({ pin: "foreign" });
});

it("uses the final same-owner key for scores and observations", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "1" });
		insertTestProfile(db, { id: "profile_me", handle: "one" });
		insertTestProfile(db, { id: "profile_user_1", handle: "other" });
		db.exec(`insert into ai_scores values ('profile','profile_me','test',1,'','','2026');
		insert into fxtwitter_observations values ('test','k','profile','profile_me','https://example.com','2026','2026',1,'f');`);
	});
	const db = localWithProvenSelf();
	await importBackup({ db, repoPath });
	expect(db.prepare("select entity_id from ai_scores").get()).toEqual({
		entity_id: "profile_user_1",
	});
	expect(
		db.prepare("select item_id from fxtwitter_observations").get(),
	).toEqual({ item_id: "profile_user_1" });
});

it("leaves an existing canonical local self and its raw pin untouched on a foreign import", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "2" });
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"2"}',
		});
		snapshot(db, "profile_me");
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "changed",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const { db } = home().switchHome();
	insertTestAccount(db, { id: "primary", handle: "@me", externalUserId: "1" });
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "me",
		rawJson: '{"id":"1","pinned_tweet_id":"pin"}',
	});
	const row = db.prepare("select * from profiles where id='profile_user_1'");
	const original = row.get();
	await importBackup({ db, repoPath });
	expect(row.get()).toEqual(original);
});

it("checks manifest-only owner proof and rejects disagreement", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, { id: "profile_me", handle: "two" });
		insertTestTweet(db, { id: "from-manifest", authorProfileId: "profile_me" });
	});
	const path = join(repoPath, "manifest.json");
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ ...manifest, selfUserId: "2" }));
	const db = localWithProvenSelf();
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select author_profile_id from tweets where id='from-manifest'")
			.get(),
	).toEqual({ author_profile_id: "profile_user_2" });
	const conflict = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
	});
	const other = join(conflict, "manifest.json");
	const exported = JSON.parse(readFileSync(other, "utf8"));
	expect(exported.selfUserId).toBe("2");
	writeFileSync(other, JSON.stringify({ ...exported, selfUserId: "3" }));
	const dest = localWithProvenSelf();
	await expect(importBackup({ db: dest, repoPath: conflict })).rejects.toThrow(
		/disagrees/,
	);
});

it("replays the same-owner fold with distinct live bios", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			bio: "Original",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "changed",
			bio: "Current",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("rejects a disputed numeric target even without an incoming profile", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "2" });
		insertTestTweet(db, {
			id: "reference-only",
			authorProfileId: "profile_me",
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_2",
		handle: "other",
		rawJson: '{"id":"3"}',
	});
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/disputed/);
});

it("rejects an outbound legacy sender proven to be another user", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "2" });
		insertTestProfile(db, {
			id: "legacy",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
		db.exec(`insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0);
		insert into dm_messages values('out','chat','legacy','text','2025','outbound',0,1)`);
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/outbound DM sender/,
	);
});

it("does not use the destination default to fold an unproven multi-account self", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "other",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "secondary",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	db.exec("update profiles set raw_json='{}'");
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/destination/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("keeps a shared tweet link with its original account", async () => {
	const link =
		"insert into link_occurrences values('tweet','shared',0,'https://t.co/test','primary',null,null,'2025')";
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		db.exec(link);
	});
	const db = localWithProvenSelf();
	db.exec(link);
	await importBackup({ db, repoPath });
	expect(db.prepare("select account_id from link_occurrences").get()).toEqual({
		account_id: "primary",
	});
});

it("does not pull existing legacy tweets into a foreign self fold", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		snapshot(db, "profile_me");
		insertTestTweet(db, { id: "incoming", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, { id: "legacy", handle: "two", rawJson: '{"id":"2"}' });
	insertTestTweet(db, { id: "original", authorProfileId: "legacy" });
	db.exec(
		"insert into dm_conversations values('chat','primary','legacy','title','accepted','2025',0,0);insert into dm_messages values('in','chat','legacy','reply','2025','inbound',0,0)",
	);
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select author_profile_id from tweets where id='original'")
			.get(),
	).toEqual({ author_profile_id: "legacy" });
	expect(db.prepare("select sender_profile_id from dm_messages").get()).toEqual(
		{ sender_profile_id: "legacy" },
	);
	expect(
		db.prepare("select handle from profiles where id='legacy'").get(),
	).toEqual({ handle: "two" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("uses the effective same-owner account handle when folding a dated rename", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@renamed",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "renamed",
			bio: "New",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_me");
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "birdclaw_stub_1",
		bio: "",
		rawJson: '{"id":"1"}',
	});
	const first = await importBackup({ db, repoPath });
	expect(
		db.prepare("select handle from profiles where id='profile_user_1'").get(),
	).toEqual({ handle: "renamed" });
	const rows = () =>
		["profiles", "profile_snapshots", "accounts"].map((t) =>
			db.prepare("select * from " + t).all(),
		);
	const prior = rows();
	const second = await importBackup({ db, repoPath });
	expect(rows()).toEqual(prior);
	expect(second.fingerprint).toEqual(first.fingerprint);
});

it("refuses a multi-account self fold through a shared legacy key", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "a", handle: "@two", externalUserId: "2" });
		insertTestAccount(db, {
			id: "b",
			handle: "@three",
			externalUserId: "3",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "old",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		db.exec(
			"insert into dm_conversations values('chat','a','peer','title','accepted','2025',0,0);insert into dm_messages values('out','chat','profile_me','message','2025','outbound',0,1)",
		);
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, { id: "legacy", handle: "old", rawJson: '{"id":"2"}' });
	insertTestTweet(db, { id: "original", authorProfileId: "legacy" });
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/legacy/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("folds an independently proven local self on a canonical-only profile import", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select author_profile_id from tweets where id='mine'").get(),
	).toEqual({ author_profile_id: "profile_user_1" });
});

it("checks retained evidence even for a revision shard skipped on partial sync", async () => {
	const { db: source, makeTempDir } = home();
	const repoPath = makeTempDir();
	insertTestAccount(source, { id: "primary", externalUserId: "2" });
	insertTestProfile(source, { id: "profile_me", handle: "two" });
	insertTestTweet(source, { id: "older", authorProfileId: "profile_me" });
	source.exec(
		`insert into tweet_revisions values('older','older',0,'{"id":"older","author_id":"3"}','test','2026-01-01')`,
	);
	const { manifest } = await exportBackup({ db: source, repoPath });
	const db = localWithProvenSelf();
	await Effect.runPromise(
		withBackupScratch((scratch) =>
			Effect.gen(function* () {
				expect(
					yield* stageBackupImportEffect(scratch, repoPath, manifest, manifest),
				).toBe(true);
				expect(() =>
					prepareBackupIdentity(db, scratch, manifest, repoPath),
				).toThrow(/tweet author/);
			}),
		),
	);
});

it.each([true, false])(
	"folds two proven same-owner profiles with an existing account: %s",
	async (configured) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@me",
				externalUserId: "1",
			});
			insertTestProfile(db, {
				id: "profile_me",
				handle: "me",
				bio: "Old",
				rawJson: '{"id":"1"}',
			});
			insertTestProfile(db, {
				id: "profile_user_1",
				handle: "current",
				bio: "New",
				rawJson: '{"id":"1"}',
			});
			snapshot(db, "profile_user_1");
			insertTestTweet(db, { id: "mine", authorProfileId: "profile_me" });
		});
		const { db } = home().switchHome();
		if (configured)
			insertTestAccount(db, {
				id: "primary",
				handle: "@me",
				externalUserId: "1",
			});
		const first = await importBackup({ db, repoPath });
		expect(db.prepare("select id,bio from profiles").all()).toEqual([
			{ id: "profile_user_1", bio: "New" },
		]);
		expect(
			db
				.prepare(
					"select handle,bio from profile_snapshots where profile_id='profile_user_1' and bio='Old'",
				)
				.all(),
		).toEqual([{ handle: "me", bio: "Old" }]);
		expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
			first.fingerprint,
		);
	},
);

it("honors earlier destination snapshot evidence when considering a same-owner fold", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "1" });
		insertTestProfile(db, {
			id: "profile_me",
			handle: "self",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "other",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	snapshot(db, "profile_me");
	db.exec(
		`update profile_snapshots set raw_json='{"id":"3"}';update profiles set raw_json='{}'`,
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/destination/);
});
it("rejects a conflicting sender for a stored inbound DM", async () => {
	function chat(db: Database, sender: string) {
		db.exec(
			"insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0)",
		);
		db.prepare(
			"insert into dm_messages values('in','chat',?,'message','2025','inbound',0,0)",
		).run(sender);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		chat(db, "profile_me");
	});
	const db = localWithProvenSelf();
	chat(db, "profile_user_3");
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/DM sender/);
});
it("refuses to lose sole-account proof when adding a second owner", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
	});
	const db = localWithProvenSelf();
	db.exec("update profiles set raw_json='{}'");
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/sole account/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("blocks indirect updates to the destination default's protected numeric profile", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "secondary",
			handle: "@two",
			externalUserId: "2",
			isDefault: 1,
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "other",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "legacy");
	});
	const db = localWithProvenSelf();
	db.exec("update profiles set raw_json='{}'");
	insertTestAccount(db, {
		id: "secondary",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "first",
		rawJson: '{"id":"1","pinned_tweet_id":"pin"}',
	});
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/local self/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("refuses a foreign follow member missing its incoming parent", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		db.exec(
			"insert into follow_snapshot_members values('local','profile_user_3','3',0)",
		);
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values ('local','primary','followers','test','complete','2025','2025')",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/follow snapshot/,
	);
});

it("refuses to discard a reserved profile with distinct live metadata", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { externalUserId: "2" });
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "birdclaw_stub_2",
			bio: "",
			rawJson: '{"id":"2"}',
			avatarUrl: "https://example.com/image.png",
		});
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/different live data/,
	);
});

it("refuses to resolve an orphan author from the destination's multi-account default", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "1" });
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestTweet(db, { id: "mine", authorProfileId: "profile_me" });
	});
	const { db } = home().switchHome();
	insertTestAccount(db, { id: "primary", handle: "@me", externalUserId: "1" });
	insertTestAccount(db, {
		id: "other",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	insertTestTweet(db, { id: "mine", authorProfileId: "profile_me" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/unproven/);
});

it.each(["destination", "source"])(
	"honors a disputed numeric profile snapshot in the %s",
	async (side) => {
		function disputed(db: Database) {
			insertTestProfile(db, {
				id: "profile_user_2",
				handle: "user",
				rawJson: '{"id":"2"}',
			});
			snapshot(db, "profile_user_2");
			db.exec(`update profile_snapshots set raw_json='{"id":"3"}'`);
		}
		const repoPath = await archive((db) => {
			insertTestAccount(db, { id: "primary", externalUserId: "2" });
			insertTestProfile(db, {
				id: "profile_me",
				handle: "two",
				rawJson: '{"id":"2"}',
			});
			insertTestTweet(db, { id: "theirs", authorProfileId: "profile_me" });
			if (side === "source") disputed(db);
		});
		const db = localWithProvenSelf();
		if (side === "destination") disputed(db);
		await expect(importBackup({ db, repoPath })).rejects.toThrow(/disputed/);
	},
);

it("adopts a proven matching default for a local self without any accounts", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "other",
			rawJson: '{"id":"1"}',
		});
	});
	const { db } = home().switchHome();
	insertTestProfile(db, {
		id: "profile_me",
		handle: "me",
		rawJson: '{"id":"1"}',
	});
	insertTestTweet(db, { id: "mine", authorProfileId: "profile_me" });
	await importBackup({ db, repoPath });
	expect(db.prepare("select is_default from accounts").get()).toEqual({
		is_default: 1,
	});
	expect(db.prepare("select author_profile_id from tweets").get()).toEqual({
		author_profile_id: "profile_user_1",
	});
});

it("keeps destination-only profile metadata when a proven self folds", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "old",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "current",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	db.exec(`insert into ai_scores values ('profile','profile_me','test',1,'','','2026');
	insert into fxtwitter_observations values ('test','k','profile','profile_me','https://example.com','2026','2026',1,'f');
	insert into fxtwitter_observations values ('test','other','profile','profile_user_1','https://example.com','2026','2026',1,'g');`);
	const first = await importBackup({ db, repoPath });
	expect(db.prepare("select entity_id from ai_scores").get()).toEqual({
		entity_id: "profile_user_1",
	});
	expect(
		db
			.prepare(
				"select item_id,count(*) n from fxtwitter_observations group by item_id",
			)
			.all(),
	).toEqual([{ item_id: "profile_user_1", n: 2 }]);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("refuses a DM link that contradicts the message direction", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "2" });
		insertTestProfile(db, {
			id: "profile_me",
			handle: "other",
			rawJson: '{"id":"2"}',
		});
		db.exec(`insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0);
		insert into dm_messages values('out','chat','profile_me','message','2025','outbound',0,1);
		insert into link_occurrences values('dm','out',0,'https://t.co/test','primary','chat','inbound','2025')`);
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/DM link direction/,
	);
});

it("rejects a changed author in an already normalized self backup", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "2" });
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		insertTestTweet(db, { id: "shared", authorProfileId: "profile_user_2" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_3",
		handle: "three",
		rawJson: '{"id":"3"}',
	});
	insertTestTweet(db, { id: "shared", authorProfileId: "profile_user_3" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/different or unproven author/,
	);
});

it("rejects a different participant on an existing conversation", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		db.exec(
			"insert into dm_conversations values('chat','primary','profile_me','title','accepted','2025',0,0)",
		);
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "other",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	db.exec(
		"insert into dm_conversations values('chat','other','profile_user_3','title','accepted','2025',0,0)",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/DM participant/,
	);
});

it("replays a proven fold with two destination accounts", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			bio: "Old",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "current",
			bio: "New",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "other",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	insertTestTweet(db, { id: "orphan", authorProfileId: "profile_me" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/unproven/);
});
it("merges identical profile metadata on a same-owner fold", async () => {
	const metadata = `insert into ai_scores values ('profile','profile_me','test',1,'','','2026');
	insert into fxtwitter_observations values ('test','k','profile','profile_me','https://example.com','2026','2026',1,'f');`;
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "current",
			rawJson: '{"id":"1"}',
		});
		db.exec(metadata);
	});
	const db = localWithProvenSelf();
	db.exec(metadata);
	const first = await importBackup({ db, repoPath });
	expect(db.prepare("select entity_id from ai_scores").all()).toEqual([
		{ entity_id: "profile_user_1" },
	]);
	expect(
		db.prepare("select item_id from fxtwitter_observations").all(),
	).toEqual([{ item_id: "profile_user_1" }]);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("refuses a conflict between a stored List owner and a translated alias", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		db.exec(
			"insert into x_lists(account_id,list_id,name,owner_profile_id,source,lists_synced_at,updated_at) values('primary','list','List','profile_me','test','2026','2026')",
		);
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "secondary",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	db.exec(
		"insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('secondary','list','List','profile_user_3','3','test','2026','2026')",
	);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/List owner/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("coalesces duplicate destination metadata during a verified same-owner fold", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "current",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "current",
		rawJson: '{"id":"1"}',
	});
	for (const key of ["profile_me", "profile_user_1"]) {
		db.prepare(
			"insert into ai_scores values ('profile',?,'test',1,'','','2026')",
		).run(key);
		db.prepare(
			"insert into fxtwitter_observations values ('test','k','profile',?,'https://example.com','2026','2026',1,'f')",
		).run(key);
	}
	const first = await importBackup({ db, repoPath });
	expect(db.prepare("select entity_id from ai_scores").all()).toEqual([
		{ entity_id: "profile_user_1" },
	]);
	expect(
		db.prepare("select item_id from fxtwitter_observations").all(),
	).toEqual([{ item_id: "profile_user_1" }]);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it.each(["list", "follow"])(
	"refuses to rewrite a stored %s ID on a same-owner fold",
	async (kind) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@me",
				externalUserId: "1",
			});
			insertTestProfile(db, {
				id: "profile_me",
				handle: "me",
				rawJson: '{"id":"1"}',
			});
			insertTestProfile(db, {
				id: "profile_user_1",
				handle: "current",
				rawJson: '{"id":"1"}',
			});
		});
		const db = localWithProvenSelf();
		db.exec(
			kind === "list"
				? "insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('primary','list','List','profile_me','2','test','2026','2026')"
				: "insert into follow_snapshot_members values('local','profile_me','2',0)",
		);
		const before = getBackupDatabaseFingerprint(db);
		await expect(importBackup({ db, repoPath })).rejects.toThrow(
			/stored numeric/,
		);
		expect(getBackupDatabaseFingerprint(db)).toEqual(before);
	},
);

it("honors an explicit List owner without an archive-wide self claim", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestAccount(db, {
			id: "other",
			handle: "@three",
			externalUserId: "3",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "three",
			rawJson: '{"id":"3"}',
		});
		db.exec(
			"insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('primary','list','List','profile_me','3','test','2026','2026')",
		);
	});
	const db = localWithProvenSelf();
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select owner_profile_id,owner_external_user_id from x_lists")
			.get(),
	).toEqual({
		owner_profile_id: "profile_user_3",
		owner_external_user_id: "3",
	});
});
it("does not adopt a multi-account default that contradicts a retained alias", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestAccount(db, {
			id: "secondary",
			handle: "@one",
			externalUserId: "1",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "one",
			rawJson: '{"id":"1"}',
		});
	});
	const { db } = home().switchHome();
	insertTestProfile(db, {
		id: "profile_me",
		handle: "one",
		rawJson: '{"id":"1"}',
	});
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/default account/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("honors stored legacy identity vetoes for a matching raw tweet author", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		insertTestTweet(db, { id: "shared", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "legacy",
		rawJson: '{"id":"2","birdclaw_identity_conflicts":["2"]}',
	});
	insertTestTweet(db, { id: "shared", authorProfileId: "legacy" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/disputed/);
});
it("reserves an orphan destination account key used for bookmarks", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "2" });
	});
	const { db } = home().switchHome();
	db.exec(
		"insert into tweet_collections(account_id,tweet_id,kind,source,raw_json,updated_at) values('primary','saved','bookmarks','test','{}','2026')",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/unproven account key/,
	);
});
it("resolves an explicit foreign List identity before allowing a legacy fold", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestAccount(db, {
			id: "four",
			handle: "@four",
			externalUserId: "4",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "current",
			rawJson: '{"id":"3"}',
		});
		db.exec(
			"insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('primary','list','List','profile_me','3','test','2026','2026')",
		);
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "third",
		rawJson: '{"id":"3"}',
	});
	insertTestTweet(db, { id: "old", authorProfileId: "legacy" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/legacy/);
});
it("refuses a conflicting stored List member ID at the translated key", async () => {
	function member(db: Database, account: string, profile: string, id: string) {
		db.prepare(
			"insert into x_list_members(account_id,list_id,profile_id,external_user_id,source,current,first_seen_at,last_seen_at,updated_at) values(?,'list',?,?,'test',1,'2026','2026','2026')",
		).run(account, profile, id);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		member(db, "primary", "profile_me", "2");
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "secondary",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	member(db, "secondary", "profile_user_2", "3");
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/stored numeric/,
	);
});

it("does not claim a destination-only reference to a missing legacy author", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestTweet(db, { id: "old", authorProfileId: "legacy" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/unproven destination/,
	);
});
it("checks the numeric target's history even on a profile-only fold", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "new",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "first",
		rawJson: '{"id":"1"}',
	});
	snapshot(db, "profile_user_1");
	db.exec(`update profile_snapshots set raw_json='{"id":"3"}'`);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/disputed/);
});
it("checks stored numeric owners after a completed multi-account fold", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "current",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "other",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	await importBackup({ db, repoPath });
	db.exec(
		"insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('primary','list','List','profile_user_1','2','test','2026','2026')",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/stored numeric/,
	);
});

it("refuses a foreign legacy fold that would normalize a local-only follow ID", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into follow_snapshot_members values('local','profile_user_2','3',0)",
	);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/stored numeric/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("refuses to fold a stored outbound DM under a different account", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "other",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	db.exec(`insert into dm_conversations values('chat','other','peer','title','accepted','2025',0,0);
	insert into dm_messages values('out','chat','profile_me','message','2025','outbound',0,1)`);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/outbound DM/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("does not normalize stored numeric references to unrelated foreign profiles", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into follow_snapshot_members values('local','profile_user_3','4',0)",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/stored numeric/,
	);
});
it("checks an edit's own raw ID for a conflicting self author", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		insertTestTweet(db, { id: "root", authorProfileId: "profile_me" });
		db.exec(
			`insert into tweet_revisions values ('root','root',0,null,'test','2026'),('root','edit',1,'{"id":"edit","author_id":"3"}','test','2026')`,
		);
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it("rejects assigning an unproven shared legacy author on a same-owner merge", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_friend",
			handle: "friend",
			rawJson: '{"id":"2"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_friend",
		handle: "friend",
		rawJson: "{}",
	});
	db.exec(
		"insert into follow_edges(account_id,direction,profile_id,external_user_id,source,current,first_seen_at,last_seen_at,updated_at) values ('primary','following','profile_friend','3','test',1,'2026','2026','2026')",
	);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/legacy|stored numeric/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("protects the local default handle when importing another owner's secondary account", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestAccount(db, {
			id: "secondary",
			handle: "@birdclaw_stale_1",
			externalUserId: "1",
			isDefault: 0,
		});
	});
	const db = localWithProvenSelf();
	const row = db.prepare("select * from accounts where is_default=1");
	const before = row.get();
	await importBackup({ db, repoPath });
	expect(row.get()).toEqual(before);
});

it.each(["incoming tweet", "stored payload", "stored tweet"])(
	"rejects edit author conflicts (%s)",
	async (side) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@two",
				externalUserId: "2",
			});
			insertTestProfile(db, {
				id: "profile_me",
				handle: "two",
				rawJson: '{"id":"2"}',
			});
			insertTestTweet(db, { id: "root", authorProfileId: "profile_me" });
			if (side === "incoming tweet") {
				insertTestProfile(db, {
					id: "profile_user_3",
					handle: "three",
					rawJson: '{"id":"3"}',
				});
				insertTestTweet(db, { id: "edit", authorProfileId: "profile_user_3" });
				db.exec(
					"insert into tweet_revisions values('root','edit',1,null,'test','2026')",
				);
			}
		});
		const db = localWithProvenSelf();
		if (side === "stored payload")
			db.exec(
				`insert into tweet_revisions values('root','edit',1,'{"id":"edit","author_id":"3"}','test','2026')`,
			);
		if (side === "stored tweet") {
			insertTestTweet(db, { id: "edit", authorProfileId: "profile_user_3" });
			db.exec(
				"insert into tweet_revision_edges values('root','edit','test','2026')",
			);
		}
		const before = getBackupDatabaseFingerprint(db);
		await expect(importBackup({ db, repoPath })).rejects.toThrow(
			/tweet author/,
		);
		expect(getBackupDatabaseFingerprint(db)).toEqual(before);
	},
);
it.each(["List", "follow"])(
	"validates a %s member with conflicting incoming IDs even without an archive-wide owner",
	async (kind) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@two",
				externalUserId: "2",
			});
			insertTestAccount(db, {
				id: "other",
				handle: "@four",
				externalUserId: "4",
				isDefault: 0,
			});
			insertTestProfile(db, {
				id: "legacy",
				handle: "three",
				rawJson: '{"id":"3"}',
			});
			if (kind === "List")
				db.exec(
					"insert into x_list_members(account_id,list_id,profile_id,external_user_id,source,current,first_seen_at,last_seen_at,updated_at) values('primary','list','legacy','5','test',1,'2026','2026','2026')",
				);
			else
				db.exec(
					"insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values ('s','primary','followers','test','complete','2025','2025');insert into follow_snapshot_members values('s','legacy','5',0)",
				);
		});
		const db = localWithProvenSelf();
		await expect(importBackup({ db, repoPath })).rejects.toThrow(
			/disputed profile identity/,
		);
	},
);
it("checks retained evidence for a destination-only self tweet before folding", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	db.exec(
		`insert into tweet_revisions values ('mine','mine',0,'{"id":"mine","author_id":"2"}','test','2026')`,
	);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it.each(["messages", "members"])(
	"refuses to claim orphaned local %s through a new foreign parent",
	async (kind) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@two",
				externalUserId: "2",
			});
			if (kind === "messages")
				db.exec(
					"insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0)",
				);
			else
				db.exec(
					"insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values ('s','primary','followers','test','complete','2025','2025')",
				);
		});
		const db = localWithProvenSelf();
		if (kind === "messages")
			db.exec(
				"insert into dm_messages values('in','chat','profile_user_3','message','2025','inbound',0,0)",
			);
		else
			db.exec(
				"insert into follow_snapshot_members values('s','profile_user_3','3',0)",
			);
		const before = getBackupDatabaseFingerprint(db);
		await expect(importBackup({ db, repoPath })).rejects.toThrow(/orphan/);
		expect(getBackupDatabaseFingerprint(db)).toEqual(before);
	},
);
it("refuses a profile-only import reassigning an orphaned author", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "legacy",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestTweet(db, { id: "orphan", authorProfileId: "legacy" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/unproven destination/,
	);
});
it("does not create a duplicate account when the multi-account default has no ID", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "other",
		handle: "@other",
		externalUserId: "2",
		isDefault: 0,
	});
	db.exec("update accounts set external_user_id=null where id='primary'");
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/default account/,
	);
});
it("reuses a proven local self for a same-owner reference-only import", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestTweet(db, { id: "new", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select author_profile_id from tweets where id='new'").get(),
	).toEqual({ author_profile_id: "profile_me" });
});

it("leaves destination-only legacy contacts alone on a foreign import", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
		snapshot(db, "profile_user_3");
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "third",
		rawJson: '{"id":"3"}',
	});
	snapshot(db, "legacy");
	db.exec(
		`update profile_snapshots set raw_json='{"id":"4"}' where profile_id='legacy'`,
	);
	insertTestTweet(db, { id: "existing", authorProfileId: "legacy" });
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select author_profile_id from tweets where id='existing'")
			.get(),
	).toEqual({ author_profile_id: "legacy" });
	expect(
		db.prepare("select handle from profiles where id='legacy'").get(),
	).toEqual({ handle: "third" });
});

it("refuses a shared legacy contact fold in a foreign backup", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "third",
		rawJson: '{"id":"3"}',
	});
	snapshot(db, "legacy");
	db.exec(
		`update profile_snapshots set raw_json='{"id":"4"}' where profile_id='legacy'`,
	);
	insertTestTweet(db, { id: "existing", authorProfileId: "legacy" });
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/legacy/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("checks stored numeric references to an account-proven self with empty raw data", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, { id: "profile_me", handle: "two", rawJson: "{}" });
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into follow_snapshot_members values('s','profile_user_2','3',0)",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/stored numeric/,
	);
});
it("checks incoming legacy snapshot evidence before assigning an inbound DM", async () => {
	function seed(db: Database, sender: string) {
		db.exec(
			"insert into dm_conversations values('chat','second','peer','title','accepted','2025',0,0)",
		);
		db.prepare(
			"insert into dm_messages values('in','chat',?,'message','2025','inbound',0,0)",
		).run(sender);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "old",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "legacy");
		db.exec(`update profile_snapshots set raw_json='{"id":"4"}'`);
		seed(db, "legacy");
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "second",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	seed(db, "profile_me");
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/disputed/);
});
it("does not discover unrelated destination aliases in a proven self fold", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "other",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	insertTestProfile(db, { id: "legacy", handle: "old", rawJson: '{"id":"1"}' });
	db.exec(
		"insert into dm_conversations values('chat','other','peer','title','accepted','2025',0,0);insert into dm_messages values('out','chat','legacy','message','2025','outbound',0,1)",
	);
	await importBackup({ db, repoPath });
	expect(db.prepare("select sender_profile_id from dm_messages").get()).toEqual(
		{ sender_profile_id: "legacy" },
	);
	expect(
		db.prepare("select author_profile_id from tweets where id='mine'").get(),
	).toEqual({ author_profile_id: "profile_user_1" });
});
it("rejects an inbound message from the canonical receiving account", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		db.exec(
			"insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0);insert into dm_messages values('in','chat','profile_user_2','message','2025','inbound',0,0)",
		);
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/inbound DM sender/,
	);
});

it("does not fold an unproven local contact through a profile-only backup", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "old",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, { id: "legacy", handle: "old", rawJson: "{}" });
	insertTestTweet(db, { id: "unknown", authorProfileId: "legacy" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/legacy/);
});

it("does not bind a missing incoming List owner to a different local contact", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		db.exec(
			"insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('primary','list','List','legacy','2','test','2026','2026')",
		);
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, { id: "legacy", handle: "old", rawJson: '{"id":"1"}' });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/legacy|disputed profile/,
	);
});
it("refuses a stored inbound DM from the receiving account during a fold", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0);insert into dm_messages values('in','chat','profile_me','message','2025','inbound',0,0)",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/inbound DM/);
});
it("checks retained authors for incoming numeric self tweets on a canonical-only fold", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestTweet(db, { id: "new", authorProfileId: "profile_user_1" });
		db.exec(
			`insert into tweet_revisions values('new','new',0,'{"id":"new","author_id":"2"}','test','2026')`,
		);
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it("refuses a legacy fold into a disputed destination contact", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "secondary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "three",
			rawJson: '{"id":"3"}',
		});
		insertTestTweet(db, { id: "foreign", authorProfileId: "legacy" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_3",
		handle: "old",
		rawJson: '{"id":"4"}',
	});
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/disputed/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("preserves an unsnapshotted incoming self bio against an existing canonical self", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "old",
			bio: "Legacy",
			rawJson: '{"id":"1","pinned_tweet_id":"pin"}',
		});
	});
	const { db } = home().switchHome();
	insertTestAccount(db, { id: "primary", handle: "@me", externalUserId: "1" });
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "me",
		bio: "Current",
		rawJson: '{"id":"1"}',
	});
	snapshot(db, "profile_user_1");
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select profile_id,json_extract(raw_json,'$.pinned_tweet_id') pin from profile_snapshots where bio='Legacy'",
			)
			.get(),
	).toEqual({ profile_id: "profile_user_1", pin: "pin" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("refuses an explicit List ID paired with a retained unproven self", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		db.exec(
			"insert into x_lists(account_id,list_id,name,owner_external_user_id,source,lists_synced_at,updated_at) values('second','list','List','2','test','2026','2026')",
		);
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "second",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	db.exec(
		"update profiles set raw_json='{}';insert into x_lists(account_id,list_id,name,owner_profile_id,source,lists_synced_at,updated_at) values('second','list','List','profile_me','test','2026','2026')",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/List owner/);
});
it("uses matching raw self proof on both sides without any accounts", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			bio: "Old",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "current",
			bio: "New",
			rawJson: '{"id":"1"}',
		});
	});
	const { db } = home().switchHome();
	insertTestProfile(db, {
		id: "profile_me",
		handle: "me",
		rawJson: '{"id":"1"}',
	});
	insertTestTweet(db, { id: "mine", authorProfileId: "profile_me" });
	const first = await importBackup({ db, repoPath });
	expect(db.prepare("select author_profile_id from tweets").get()).toEqual({
		author_profile_id: "profile_user_1",
	});
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("checks an incoming snapshot even when the shared legacy row has no live ID", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, { id: "legacy", handle: "contact", rawJson: "{}" });
		snapshot(db, "legacy");
		db.exec(`update profile_snapshots set raw_json='{"id":"3"}'`);
		insertTestTweet(db, { id: "from-backup", authorProfileId: "legacy" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "contact",
		rawJson: '{"id":"2"}',
	});
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/conflicting|disputed|unproven/,
	);
});
it("preserves a raw-only incoming pin beside an otherwise matching canonical snapshot", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1","pinned_tweet_id":"incoming"}',
		});
	});
	const { db } = home().switchHome();
	insertTestAccount(db, { id: "primary", handle: "@me", externalUserId: "1" });
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "me",
		rawJson: '{"id":"1","pinned_tweet_id":"current"}',
	});
	snapshot(db, "profile_user_1");
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profile_snapshots where profile_id='profile_user_1' order by pin",
			)
			.all(),
	).toEqual([{ pin: "current" }, { pin: "incoming" }]);
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profiles",
			)
			.get(),
	).toEqual({ pin: "current" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("refuses an unidentified incoming List owner paired with a retained numeric ID", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, { id: "unknown", handle: "person", rawJson: "{}" });
		db.exec(
			"insert into x_lists(account_id,list_id,name,owner_profile_id,source,lists_synced_at,updated_at) values('primary','list','List','unknown','test','2026','2026')",
		);
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('primary','list','List','profile_me','1','test','2026','2026')",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/List owner/);
});
it("does not let a same-owner backup bind an unidentified friend to a known contact", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_friend",
			handle: "friend",
			rawJson: "{}",
		});
		insertTestTweet(db, { id: "unknown", authorProfileId: "profile_friend" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_friend",
		handle: "friend",
		rawJson: '{"id":"3"}',
	});
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/unproven shared/,
	);
});
it("preserves the unsnapshotted destination self before retiring its key", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			bio: "",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "current",
			bio: "Current",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	db.exec(
		`update profiles set bio='Local', raw_json='{"id":"1","pinned_tweet_id":"local"}'`,
	);
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select profile_id,json_extract(raw_json,'$.pinned_tweet_id') pin from profile_snapshots where bio='Local'",
			)
			.get(),
	).toEqual({ profile_id: "profile_user_1", pin: "local" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("refuses a disputed shared key in an ownerless backup", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "legacy",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "second",
		rawJson: '{"id":"2"}',
	});
	insertTestTweet(db, { id: "existing", authorProfileId: "legacy" });
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/legacy/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("does not discover destination-only contacts on an ownerless import", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, { id: "legacy", handle: "old", rawJson: '{"id":"3"}' });
	snapshot(db, "legacy");
	db.exec(`update profile_snapshots set raw_json='{"id":"4"}'`);
	insertTestTweet(db, { id: "existing", authorProfileId: "legacy" });
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select author_profile_id from tweets where id='existing'")
			.get(),
	).toEqual({ author_profile_id: "legacy" });
});
it("does not use a disputed standalone contact as proof for a stored self tweet", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "old",
			rawJson: '{"id":"1","birdclaw_identity_conflicts":["1"]}',
		});
		insertTestTweet(db, { id: "mine", authorProfileId: "legacy" });
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/disputed|unproven/,
	);
});
it("leaves unrelated stored DM evidence alone on a tweet-only same-owner merge", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestTweet(db, { id: "new", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "other",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	db.exec(
		"insert into dm_conversations values('chat','other','peer','title','accepted','2025',0,0);insert into dm_messages values('out','chat','profile_me','message','2025','outbound',0,1)",
	);
	await importBackup({ db, repoPath });
	expect(db.prepare("select sender_profile_id from dm_messages").get()).toEqual(
		{ sender_profile_id: "profile_me" },
	);
});
it("checks snapshot-only legacy proof before rewriting local follow IDs", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "friend",
			rawJson: '{"id":"2"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "friend",
		rawJson: '{"id":"2"}',
	});
	snapshot(db, "legacy");
	db.exec(
		"update profiles set raw_json='{}' where id='legacy';insert into follow_snapshot_members values('s','legacy','3',0)",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/stored numeric/,
	);
});
it("refuses to combine two unproved contacts on the same local key", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, { id: "legacy", handle: "friend", rawJson: "{}" });
		insertTestTweet(db, { id: "other", authorProfileId: "legacy" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, { id: "legacy", handle: "friend", rawJson: "{}" });
	insertTestTweet(db, { id: "existing", authorProfileId: "legacy" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/unproven shared/,
	);
});
it("refuses a profile-only upsert that would rename an unidentified contact", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "legacy",
			handle: "third",
			bio: "Other",
			rawJson: "{}",
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "old",
		bio: "Original",
		rawJson: "{}",
	});
	insertTestTweet(db, { id: "existing", authorProfileId: "legacy" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/unproven/);
});
it("preserves the local self key on a shared foreign conversation and message", async () => {
	function thread(db: Database, profile: string) {
		db.prepare(
			"insert into dm_conversations values('chat','second',?,'title','accepted','2025',0,0)",
		).run(profile);
		db.prepare(
			"insert into dm_messages values('in','chat',?,'message','2025','inbound',0,0)",
		).run(profile);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "first",
			rawJson: '{"id":"1"}',
		});
		thread(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "second",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	thread(db, "profile_me");
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select participant_profile_id from dm_conversations").get(),
	).toEqual({ participant_profile_id: "profile_me" });
	expect(db.prepare("select sender_profile_id from dm_messages").get()).toEqual(
		{ sender_profile_id: "profile_me" },
	);
});
it.each(["ai_scores", "fxtwitter_observations"])(
	"refuses a missing legacy profile key in %s",
	async (table) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@two",
				externalUserId: "2",
			});
			db.exec(
				table === "ai_scores"
					? "insert into ai_scores values ('profile','legacy','test',1,'','','2026')"
					: "insert into fxtwitter_observations values ('test','k','profile','legacy','https://example.com','2026','2026',1,'f')",
			);
		});
		const db = localWithProvenSelf();
		insertTestProfile(db, {
			id: "legacy",
			handle: "friend",
			rawJson: '{"id":"3"}',
		});
		await expect(importBackup({ db, repoPath })).rejects.toThrow(/legacy/);
	},
);
it("keeps sole-account proof for retained references without a self row", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
	});
	const { db } = home().switchHome();
	insertTestAccount(db, { id: "primary", handle: "@me", externalUserId: "1" });
	insertTestTweet(db, { id: "mine", authorProfileId: "profile_me" });
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/unproven|sole account/,
	);
});
it("checks nested organization keys before attaching a snapshot to a local contact", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "three",
			rawJson: '{"id":"3"}',
		});
		snapshot(db, "profile_user_3");
		db.exec(
			`update profile_snapshots set affiliations_json='[{"organizationProfileId":"legacy"}]'`,
		);
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "unrelated",
		rawJson: '{"id":"4"}',
	});
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/organization/);
});
it("does not authorize a self fold from a contact in an ownerless tweet backup", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		insertTestTweet(db, { id: "other", authorProfileId: "profile_user_2" });
	});
	const db = localWithProvenSelf();
	const before = db
		.prepare("select * from profiles where id='profile_me'")
		.get();
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select * from profiles where id='profile_me'").get(),
	).toEqual(before);
	expect(
		db.prepare("select author_profile_id from tweets where id='mine'").get(),
	).toEqual({ author_profile_id: "profile_me" });
});

it("refuses an account key collision with an unknown destination owner", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { id: "primary", externalUserId: "2" });
	});
	const { db } = home().switchHome();
	insertTestAccount(db, { id: "primary", handle: "@me", externalUserId: null });
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/unproven account key/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});

it("refreshes a verified canonical default across two multi-account archives", async () => {
	function seed(db: Database, bio: string) {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestAccount(db, {
			id: "other",
			handle: "@two",
			externalUserId: "2",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			bio,
			rawJson: '{"id":"1"}',
		});
	}
	const repoPath = await archive((db) => {
		seed(db, "New");
		snapshot(db, "profile_user_1");
	});
	const { db } = home().switchHome();
	seed(db, "Old");
	const first = await importBackup({ db, repoPath });
	expect(
		db.prepare("select bio from profiles where id='profile_user_1'").get(),
	).toEqual({ bio: "New" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("folds a proven local self from a normalized multi-account export", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestAccount(db, {
			id: "other",
			handle: "@two",
			externalUserId: "2",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			bio: "New",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	const first = await importBackup({ db, repoPath });
	expect(db.prepare("select id,bio from profiles").all()).toEqual([
		{ id: "profile_user_1", bio: "New" },
	]);
	expect(db.prepare("select author_profile_id from tweets").get()).toEqual({
		author_profile_id: "profile_user_1",
	});
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("imports a proven self tweet without a profile into a fresh archive", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestTweet(db, { id: "reference", authorProfileId: "profile_me" });
	});
	const { db } = home().switchHome();
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select p.id from tweets t join profiles p on p.id=t.author_profile_id",
			)
			.get(),
	).toEqual({ id: "profile_user_1" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("points a scoped outbound sender at the surviving key on a multi-account refresh", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestAccount(db, {
			id: "other",
			handle: "@two",
			externalUserId: "2",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		db.exec(
			"insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0);insert into dm_messages values('out','chat','profile_me','message','2025','outbound',0,1)",
		);
	});
	const db = localWithProvenSelf();
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select p.id from dm_messages m join profiles p on p.id=m.sender_profile_id",
			)
			.get(),
	).toEqual({ id: "profile_user_1" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("checks a canonical DM sender against its stored identity without a global owner", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestAccount(db, {
			id: "other",
			handle: "@four",
			externalUserId: "4",
			isDefault: 0,
		});
		db.exec(
			"insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0);insert into dm_messages values('out','chat','profile_user_2','message','2025','outbound',0,1)",
		);
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_2",
		handle: "three",
		rawJson: '{"id":"3"}',
	});
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/disputed/);
});
it("checks stored outbound messages for every shared legacy key being folded", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "old",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "other",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	insertTestProfile(db, { id: "legacy", handle: "old", rawJson: '{"id":"1"}' });
	db.exec(
		"insert into dm_conversations values('chat','other','peer','title','accepted','2025',0,0);insert into dm_messages values('out','chat','legacy','message','2025','outbound',0,1)",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/outbound DM/);
});
it("does not discard the sole default's inferred account identity on a foreign import", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "secondary",
			handle: "@two",
			externalUserId: "2",
		});
	});
	const db = localWithProvenSelf();
	db.exec("update accounts set external_user_id=null");
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/sole account/);
});
it("checks destination outbound messages before filling a missing numeric sender", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, { id: "profile_me", handle: "two", rawJson: "{}" });
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into dm_conversations values('chat','primary','peer','title','accepted','2025',0,0);insert into dm_messages values('out','chat','profile_user_2','message','2025','outbound',0,1)",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/outbound DM/);
});
it("preserves both raw pins when a later merge changes an affiliation", () => {
	const { db } = home();
	insertTestProfile(db, {
		id: "profile_user_3",
		handle: "member",
		rawJson: '{"id":"3"}',
	});
	insertTestProfile(db, {
		id: "profile_me",
		handle: "org",
		rawJson: '{"id":"1"}',
	});
	db.exec(
		"insert into profile_affiliations(subject_profile_id,organization_profile_id,label,source,is_active,first_seen_at,last_seen_at,raw_json,updated_at) values('profile_user_3','profile_me','org','test',1,'2026','2026','{}','2026')",
	);
	const profile = db
		.prepare("select * from profiles where id='profile_user_3'")
		.get() as Record<string, unknown>;
	for (const pin of ["first", "second"])
		recordProfileSnapshot(
			db,
			"profile_user_3",
			"identity_merge",
			new Date(0).toISOString(),
			{
				...profile,
				raw_json: JSON.stringify({ id: "3", pinned_tweet_id: pin }),
			},
		);
	const rows = db.prepare("select * from profile_snapshots").all() as Record<
		string,
		unknown
	>[];
	for (const row of rows)
		remapBackupSnapshot(row, () => "profile_user_1", false);
	rekeyProfileSnapshots(db, "profile_me", "profile_user_1");
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profile_snapshots order by pin",
			)
			.all(),
	).toEqual([{ pin: "first" }, { pin: "second" }]);
	expect(new Set(rows.map((r) => r.snapshot_hash)).size).toBe(2);
});
it("checks stored tweet evidence before filling a missing numeric author", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, { id: "profile_me", handle: "two", rawJson: "{}" });
	});
	const db = localWithProvenSelf();
	insertTestTweet(db, { id: "existing", authorProfileId: "profile_user_2" });
	db.exec(
		`insert into tweet_revisions values('existing','existing',0,'{"id":"existing","author_id":"3"}','test','2026')`,
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it("keeps a foreign self's raw pin beside an existing numeric profile", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "old",
			bio: "Old",
			rawJson: '{"id":"2","pinned_tweet_id":"pin"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_2",
		handle: "two",
		bio: "Current",
		rawJson: '{"id":"2"}',
	});
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profile_snapshots where profile_id='profile_user_2' and bio='Old'",
			)
			.get(),
	).toEqual({ pin: "pin" });
	expect(
		db.prepare("select bio from profiles where id='profile_user_2'").get(),
	).toEqual({ bio: "Current" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("refuses two orphaned scores under the same legacy key", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "secondary",
			handle: "@two",
			externalUserId: "2",
		});
		db.exec(
			"insert into ai_scores values('profile','missing','test',9,'Other','','2026')",
		);
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into ai_scores values('profile','missing','test',1,'Local','','2026')",
	);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/legacy/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("provides a numeric stub for a proven foreign owner without profile data", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestTweet(db, { id: "foreign", authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select p.id from tweets t join profiles p on p.id=t.author_profile_id where t.id='foreign'",
			)
			.get(),
	).toEqual({ id: "profile_user_2" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it.each([false, true])(
	"reuses snapshot proof for the actual same-owner fold (existing target: %s)",
	async (exists) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@me",
				externalUserId: "1",
			});
			insertTestProfile(db, {
				id: "profile_user_1",
				handle: "current",
				rawJson: '{"id":"1"}',
			});
			insertTestTweet(db, { id: "new", authorProfileId: "profile_me" });
		});
		const db = localWithProvenSelf();
		snapshot(db, "profile_me");
		db.exec("update profiles set raw_json='{}'");
		if (exists)
			insertTestProfile(db, {
				id: "profile_user_1",
				handle: "current",
				rawJson: '{"id":"1"}',
			});
		const first = await importBackup({ db, repoPath });
		expect(
			db.prepare("select distinct author_profile_id from tweets").all(),
		).toEqual([{ author_profile_id: "profile_user_1" }]);
		expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
			first.fingerprint,
		);
	},
);
it("keeps one proven relationship across local alias and canonical member keys", async () => {
	function membership(db: Database, profile: string) {
		db.prepare(
			"insert into x_list_members(account_id,list_id,profile_id,external_user_id,source,current,first_seen_at,last_seen_at,updated_at) values('second','list',?,'1','test',1,'2026','2026','2026')",
		).run(profile);
		db.prepare(
			"insert into follow_edges(account_id,direction,profile_id,external_user_id,source,current,first_seen_at,last_seen_at,updated_at) values('second','following',?,'1','test',1,'2026','2026','2026')",
		).run(profile);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
		membership(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "second",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	membership(db, "profile_me");
	await importBackup({ db, repoPath });
	for (const table of ["x_list_members", "follow_edges"])
		expect(
			db.prepare(`select profile_id,external_user_id from ${table}`).all(),
		).toEqual([{ profile_id: "profile_me", external_user_id: "1" }]);
});
it("refuses follow snapshot collisions created by account remapping", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestAccount(db, {
			id: "other",
			handle: "@three",
			externalUserId: "3",
			isDefault: 0,
		});
		db.exec(`insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values ('follow_snapshot_archive_primary_followers','primary','followers','test','complete','2025','2025'),('follow_snapshot_archive_account_x_2_followers','other','followers','test','complete','2025','2025');
		insert into follow_snapshot_members values ('follow_snapshot_archive_primary_followers','profile_user_4','4',0),('follow_snapshot_archive_account_x_2_followers','profile_user_5','5',0)`);
	});
	const db = localWithProvenSelf();
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/duplicate.*follow snapshot/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("checks retained authors before rekeying a shared legacy contact", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "friend",
			rawJson: '{"id":"2"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "legacy",
		handle: "friend",
		rawJson: '{"id":"2"}',
	});
	insertTestTweet(db, { id: "old-tweet", authorProfileId: "legacy" });
	db.exec(
		`insert into tweet_revisions values('old-tweet','old-tweet',0,'{"id":"old-tweet","author_id":"3"}','test','2026')`,
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it.each(["chat", "message"])(
	"does not claim a local DM link through a missing %s",
	async (kind) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "second",
				handle: "@two",
				externalUserId: "2",
			});
			db.exec(
				"insert into dm_conversations values('chat','second','peer','title','accepted','2025',0,0)",
			);
			if (kind === "message")
				db.exec(
					"insert into dm_messages values('in','chat','profile_user_3','message','2025','inbound',0,0)",
				);
		});
		const db = localWithProvenSelf();
		db.prepare(
			"insert into link_occurrences values('dm','in',0,'https://t.co/link','primary',?,'inbound','2025')",
		).run(kind === "message" ? "old" : "chat");
		await expect(importBackup({ db, repoPath })).rejects.toThrow(/orphan/);
	},
);
it("keeps distinct historical pins on a translated self snapshot collision", async () => {
	function history(db: Database, key: string, pin: string) {
		insertTestProfile(db, {
			id: key,
			handle: "two",
			rawJson: JSON.stringify({ id: "2", pinned_tweet_id: pin }),
		});
		recordProfileSnapshot(db, key, "test", date);
		db.prepare("update profiles set raw_json=? where id=?").run(
			'{"id":"2"}',
			key,
		);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		history(db, "profile_me", "remote");
	});
	const db = localWithProvenSelf();
	history(db, "profile_user_2", "local");
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profile_snapshots where profile_id='profile_user_2' and json_extract(raw_json,'$.pinned_tweet_id') is not null order by pin",
			)
			.all(),
	).toEqual([{ pin: "local" }, { pin: "remote" }]);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it.each(["profile_me", "profile_user_2"])(
	"retains the local pin on a foreign historical organization (%s)",
	async (org) => {
		function seed(db: Database, org: string, pin: string, observed: string) {
			insertTestProfile(db, {
				id: "profile_user_1",
				handle: "one",
				rawJson: JSON.stringify({ id: "1", pinned_tweet_id: pin }),
			});
			insertTestProfile(db, { id: org, handle: "two", rawJson: '{"id":"2"}' });
			db.prepare(
				"insert into profile_affiliations(subject_profile_id,organization_profile_id,label,source,is_active,first_seen_at,last_seen_at,raw_json,updated_at) values('profile_user_1',?,'label','test',1,'2026','2026','{}','2026')",
			).run(org);
			recordProfileSnapshot(db, "profile_user_1", "test", observed);
		}
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "second",
				handle: "@two",
				externalUserId: "2",
			});
			seed(db, org, "remote", "2026-02-01");
		});
		const { db } = home().switchHome();
		insertTestAccount(db, {
			id: "primary",
			handle: "@one",
			externalUserId: "1",
		});
		seed(db, "profile_user_2", "local", "2026-01-01");
		const first = await importBackup({ db, repoPath });
		expect(
			db
				.prepare(
					"select json_extract(raw_json,'$.pinned_tweet_id') pin from profile_snapshots where profile_id='profile_user_1' order by pin",
				)
				.all(),
		).toEqual([{ pin: "local" }, { pin: "remote" }]);
		expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
			first.fingerprint,
		);
	},
);
it("checks a revision-only import against a stored self tweet", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		db.exec(
			`insert into tweet_revisions values('mine','edit',1,'{"id":"edit","author_id":"2"}','test','2026')`,
		);
	});
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it("checks a missing numeric author created through explicit List owner evidence", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "three",
			rawJson: '{"id":"3"}',
		});
		db.exec(
			"insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('second','list','List','profile_me','3','test','2026','2026')",
		);
	});
	const db = localWithProvenSelf();
	insertTestTweet(db, { id: "existing", authorProfileId: "profile_user_3" });
	db.exec(
		`insert into tweet_revisions values('existing','existing',0,'{"id":"existing","author_id":"4"}','test','2026')`,
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it("refuses an edit-only link to an unproven stored self author", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		db.exec(
			`insert into tweet_revisions values('mine','edit',1,'{"id":"edit","author_id":"2"}','test','2026')`,
		);
	});
	const db = localWithProvenSelf();
	db.exec("update profiles set raw_json='{}'");
	insertTestAccount(db, {
		id: "second",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/unproven/);
});
it("does not erase the only List owner ID when a backup supplies an empty string", async () => {
	function list(db: Database, id: string) {
		db.prepare(
			"insert into x_lists(account_id,list_id,name,owner_external_user_id,source,lists_synced_at,updated_at) values('primary','list','List',?,'test','2026','2026')",
		).run(id);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		list(db, "");
	});
	const db = localWithProvenSelf();
	list(db, "3");
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select owner_external_user_id from x_lists").get(),
	).toEqual({ owner_external_user_id: "3" });
});
it("checks the author of an incoming contact tweet against stored edit links", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "three",
			rawJson: '{"id":"3"}',
		});
		insertTestTweet(db, { id: "edit", authorProfileId: "profile_user_3" });
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into tweet_revision_edges values('mine','edit','test','2026')",
	);
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("refuses a cross-author edit joining two chains through missing bodies", async () => {
	const repoPath = await archive((db) => {
		db.exec(
			"insert into tweet_revision_edges values('gap1','gap2','test','2026')",
		);
	});
	const db = localWithProvenSelf();
	insertTestTweet(db, { id: "other", authorProfileId: "profile_user_2" });
	db.exec(
		"insert into tweet_revision_edges values('mine','gap1','test','2026'),('gap2','other','test','2026')",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it("preserves both historical and current raw pins on a canonical-only fold", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "current",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "current",
		rawJson: '{"id":"1"}',
	});
	db.exec(
		`update profiles set raw_json='{"id":"1","pinned_tweet_id":"older"}' where id='profile_me'`,
	);
	recordProfileSnapshot(db, "profile_me", "test", date);
	db.exec(
		`update profiles set raw_json='{"id":"1","pinned_tweet_id":"newer"}' where id='profile_me'`,
	);
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profile_snapshots where profile_id='profile_user_1' order by pin",
			)
			.all(),
	).toEqual([{ pin: "newer" }, { pin: "older" }]);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("refuses an unproven follow-event reassignment through a shared event ID", async () => {
	function event(db: Database, id: string) {
		db.prepare(
			"insert into follow_events(id,account_id,direction,profile_id,external_user_id,kind,event_at,snapshot_id) values('shared','second','following','profile_me',?,'started','2026','s')",
		).run(id);
		db.exec(
			"insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values('s','second','following','test','complete','2026','2026')",
		);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		event(db, "2");
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "second",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	db.exec("update profiles set raw_json='{}'");
	event(db, "");
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/unproven.*follow/,
	);
});
it("refuses edit links across retained authors without tweet bodies", async () => {
	const repoPath = await archive((db) => {
		db.exec(
			"insert into tweet_revision_edges values('one','two','test','2026')",
		);
	});
	const db = localWithProvenSelf();
	db.exec(
		`insert into tweet_revisions values('one','one',0,'{"id":"one","author_id":"1"}','test','2026'),('two','two',0,'{"id":"two","author_id":"2"}','test','2026')`,
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it("keeps the proven local self on a shared tweet if a canonical author row is absent", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestTweet(db, { id: "mine", authorProfileId: "profile_user_1" });
	});
	const db = localWithProvenSelf();
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select p.id from tweets t join profiles p on p.id=t.author_profile_id where t.id='mine'",
			)
			.get(),
	).toEqual({ id: "profile_me" });
});

it("protects the local canonical self's active bio entities on foreign imports", async () => {
	function entity(db: Database, active: number, seen: string) {
		db.prepare(
			"insert into profile_bio_entities(profile_id,kind,value,source,is_active,first_seen_at,last_seen_at,raw_json) values('profile_user_1','handle','@org','test',?,'2025',?,'{}')",
		).run(active, seen);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			bio: "Other",
			rawJson: '{"id":"1"}',
		});
		entity(db, 0, "2026");
	});
	const { db } = home().switchHome();
	insertTestAccount(db, { id: "primary", handle: "@me", externalUserId: "1" });
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "me",
		bio: "@org",
		rawJson: '{"id":"1"}',
	});
	entity(db, 1, "2025");
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select is_active from profile_bio_entities where profile_id='profile_user_1'",
			)
			.get(),
	).toEqual({ is_active: 1 });
});
it("protects orphaned local events when a foreign follow snapshot arrives", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		db.exec(
			"insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values('s','second','following','test','complete','2026','2026')",
		);
	});
	const db = localWithProvenSelf();
	db.exec(
		"insert into follow_events(id,account_id,direction,profile_id,external_user_id,kind,event_at,snapshot_id) values('e','primary','following','profile_user_3','3','started','2026','s')",
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/orphan/);
});
it("checks stored authors before materializing secondary account profiles", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestAccount(db, {
			id: "secondary",
			handle: "@three",
			externalUserId: "3",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "three",
			rawJson: '{"id":"3"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestTweet(db, { id: "old", authorProfileId: "profile_user_3" });
	db.exec(
		`insert into tweet_revisions values('old','old',0,'{"id":"old","author_id":"4"}','test','2026')`,
	);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/tweet author/);
});
it.each([false, true])(
	"can add a secondary account if the verified self is retired (alias: %s)",
	async (includeAlias) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				handle: "@me",
				externalUserId: "1",
			});
			insertTestAccount(db, {
				id: "second",
				handle: "@two",
				externalUserId: "2",
				isDefault: 0,
			});
			if (includeAlias)
				insertTestProfile(db, {
					id: "profile_me",
					handle: "me",
					rawJson: '{"id":"1"}',
				});
			insertTestProfile(db, {
				id: "profile_user_1",
				handle: "current",
				rawJson: '{"id":"1"}',
			});
		});
		const db = localWithProvenSelf();
		db.exec("update profiles set raw_json='{}'");
		const first = await importBackup({ db, repoPath });
		expect(
			db.prepare("select author_profile_id from tweets where id='mine'").get(),
		).toEqual({ author_profile_id: "profile_user_1" });
		expect(db.prepare("select count(*) n from accounts").get()).toEqual({
			n: 2,
		});
		expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
			first.fingerprint,
		);
	},
);
it("checks a retained revision-only shard on replay against a stored self author", async () => {
	const { db: source, makeTempDir } = home();
	const repoPath = makeTempDir();
	source.exec(
		`insert into tweet_revisions values('mine','mine',0,'{"id":"mine","author_id":"2"}','test','2026')`,
	);
	const { manifest } = await exportBackup({ db: source, repoPath });
	const db = localWithProvenSelf();
	await Effect.runPromise(
		withBackupScratch((scratch) =>
			Effect.gen(function* () {
				expect(
					yield* stageBackupImportEffect(scratch, repoPath, manifest, manifest),
				).toBe(true);
				expect(() =>
					prepareBackupIdentity(db, scratch, manifest, repoPath),
				).toThrow(/tweet author/);
			}),
		),
	);
});
it("keeps a shared follow event attached to a proven local self without a numeric row", async () => {
	function event(db: Database, key: string) {
		db.prepare(
			"insert into follow_events(id,account_id,direction,profile_id,external_user_id,kind,event_at,snapshot_id) values('shared','second','following',?,'1','started','2026','s')",
		).run(key);
		db.exec(
			"insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values ('s','second','following','test','complete','2026','2026')",
		);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		event(db, "profile_user_1");
	});
	const db = localWithProvenSelf();
	insertTestAccount(db, {
		id: "second",
		handle: "@two",
		externalUserId: "2",
		isDefault: 0,
	});
	event(db, "profile_me");
	await importBackup({ db, repoPath });
	expect(db.prepare("select profile_id from follow_events").get()).toEqual({
		profile_id: "profile_me",
	});
});
it("replays unchanged snapshot affiliations without inferring a new organization identity", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, { id: "org", handle: "org", rawJson: "{}" });
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "contact",
			rawJson: '{"id":"3"}',
		});
		snapshot(db, "profile_user_3");
		db.exec(
			`update profile_snapshots set affiliations_json='[{"organizationProfileId":"org"}]'`,
		);
	});
	const db = localWithProvenSelf();
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
it("retains account-free owner proof across a later foreign merge", async () => {
	const refresh = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1","pinned_tweet_id":"pin"}',
		});
	});
	const foreign = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "changed",
			bio: "Other",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const { db, makeTempDir } = home().switchHome();
	insertTestProfile(db, {
		id: "profile_me",
		handle: "me",
		rawJson: '{"id":"1","pinned_tweet_id":"pin"}',
	});
	await importBackup({ db, repoPath: refresh });
	const current = db.prepare(
		"select * from profiles where id='profile_user_1'",
	);
	const before = current.get();
	await importBackup({ db, repoPath: foreign });
	expect(current.get()).toEqual(before);
	expect(
		(await exportBackup({ db, repoPath: makeTempDir() })).manifest.selfUserId,
	).toBe("1");
});
it("keeps a canonical author when a matching incoming legacy author has only snapshot proof", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "old",
			rawJson: '{"id":"3"}',
		});
		snapshot(db, "legacy");
		db.exec("update profiles set raw_json='{}'");
		insertTestTweet(db, { id: "existing", authorProfileId: "legacy" });
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_3",
		handle: "current",
		rawJson: '{"id":"3"}',
	});
	insertTestTweet(db, { id: "existing", authorProfileId: "profile_user_3" });
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select author_profile_id from tweets where id='existing'")
			.get(),
	).toEqual({ author_profile_id: "profile_user_3" });
});
it("keeps the owner of an accountless fresh import across another export and foreign merge", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_me",
			handle: "one",
			rawJson: '{"id":"1","pinned_tweet_id":"local"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
	});
	const foreign = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "other",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "changed",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const { db, makeTempDir } = home().switchHome();
	await importBackup({ db, repoPath });
	expect(
		(await exportBackup({ db, repoPath: makeTempDir() })).manifest.selfUserId,
	).toBe("1");
	await importBackup({ db, repoPath: foreign });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profiles where id='profile_user_1'",
			)
			.get(),
	).toEqual({ pin: "local" });
});
it("does not use a contact as a new owner after an accountless fold", async () => {
	const refresh = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "one",
			rawJson: '{"id":"1","pinned_tweet_id":"local"}',
		});
	});
	const foreign = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "other",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "changed",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const { db } = home().switchHome();
	insertTestProfile(db, {
		id: "profile_me",
		handle: "one",
		rawJson: '{"id":"1","pinned_tweet_id":"local"}',
	});
	insertTestProfile(db, {
		id: "profile_user_2",
		handle: "two",
		rawJson: '{"id":"2"}',
	});
	await importBackup({ db, repoPath: refresh });
	await importBackup({ db, repoPath: foreign });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.pinned_tweet_id') pin from profiles where id='profile_user_1'",
			)
			.get(),
	).toEqual({ pin: "local" });
});
it("leaves a destination-only List owner field unset when a foreign contact folds", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "contact",
			handle: "three",
			rawJson: '{"id":"3"}',
		});
	});
	const db = localWithProvenSelf();
	insertTestProfile(db, {
		id: "profile_user_3",
		handle: "current",
		rawJson: '{"id":"3"}',
	});
	db.exec(
		"insert into x_lists(account_id,list_id,name,owner_profile_id,source,lists_synced_at,updated_at) values('primary','list','List','profile_user_3','test','2026','2026')",
	);
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select owner_external_user_id from x_lists").get(),
	).toEqual({ owner_external_user_id: null });
});
it("adopts a proven default after importing a secondary account first", async () => {
	const secondary = await archive((db) => {
		insertTestAccount(db, { id: "other", handle: "@two", externalUserId: "2" });
	});
	const primary = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
	});
	const { db } = home().switchHome();
	insertTestProfile(db, {
		id: "profile_me",
		handle: "me",
		rawJson: '{"id":"1"}',
	});
	await importBackup({ db, repoPath: secondary });
	await importBackup({ db, repoPath: primary });
	expect(
		db.prepare("select id from accounts where is_default=1").all(),
	).toEqual([{ id: "primary" }]);
});
it("folds both proven self profiles when initializing from several accounts", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@one",
			externalUserId: "1",
		});
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
			isDefault: 0,
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "old",
			bio: "Legacy",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "one",
			bio: "New",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const { db, makeTempDir } = home().switchHome();
	const first = await importBackup({ db, repoPath });
	expect(db.prepare("select id,bio from profiles").all()).toEqual([
		{ id: "profile_user_1", bio: "New" },
	]);
	expect(
		db.prepare("select bio from profile_snapshots where bio='Legacy'").get(),
	).toEqual({ bio: "Legacy" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		(await exportBackup({ db, repoPath: makeTempDir() })).manifest.selfUserId,
	).toBe("1");
});
it("never uses a matching contact to authorize an account-free fold", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_me",
			handle: "two",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_2",
			handle: "alternate",
			rawJson: '{"id":"2"}',
		});
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "changed",
			rawJson: '{"id":"1"}',
		});
		snapshot(db, "profile_user_1");
	});
	const { db } = home().switchHome();
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "one",
		rawJson: '{"id":"1","pinned_tweet_id":"pin"}',
	});
	insertTestProfile(db, {
		id: "profile_user_2",
		handle: "two",
		rawJson: '{"id":"2"}',
	});
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/destination owner/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
it("keeps ordinary contact snapshots keyed by visible state when only raw metrics change", async () => {
	function observe(db: Database, n: number) {
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "contact",
			rawJson: JSON.stringify({ id: "3", views: n }),
		});
		recordProfileSnapshot(db, "profile_user_3", "test", "2026-01-0" + n);
	}
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
			handle: "@me",
			externalUserId: "1",
		});
		observe(db, 2);
	});
	const db = localWithProvenSelf();
	observe(db, 1);
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select json_extract(raw_json,'$.views') n from profile_snapshots where profile_id='profile_user_3'",
			)
			.all(),
	).toEqual([{ n: 2 }]);
});
it("keeps the owner after an accountless fold leaves a default without its ID", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "me",
			rawJson: '{"id":"1"}',
		});
	});
	const db = localWithProvenSelf();
	db.exec("update accounts set external_user_id=null");
	await importBackup({ db, repoPath });
	expect(
		(await exportBackup({ db, repoPath: home().makeTempDir() })).manifest
			.selfUserId,
	).toBe("1");
});
it("preserves manifest-only self proof on restore and re-export", async () => {
	const repoPath = await archive((db) => {
		insertTestProfile(db, { id: "profile_me", handle: "old", rawJson: "{}" });
		insertTestTweet(db, { id: "test", authorProfileId: "profile_me" });
	});
	const file = join(repoPath, "manifest.json");
	writeFileSync(
		file,
		JSON.stringify({
			...JSON.parse(readFileSync(file, "utf8")),
			selfUserId: "2",
		}),
	);
	const { db, makeTempDir } = home().switchHome();
	await importBackup({ db, repoPath, mode: "replace" });
	const next = makeTempDir();
	expect((await exportBackup({ db, repoPath: next })).manifest.selfUserId).toBe(
		"2",
	);
	const dest = localWithProvenSelf();
	await importBackup({ db: dest, repoPath: next });
	expect(
		dest.prepare("select author_profile_id from tweets where id='test'").get(),
	).toEqual({ author_profile_id: "profile_user_2" });
});
it("replays a foreign legacy contact whose ID is proven only in history", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "second",
			handle: "@two",
			externalUserId: "2",
		});
		insertTestProfile(db, {
			id: "legacy",
			handle: "contact",
			rawJson: '{"id":"3"}',
		});
		snapshot(db, "legacy");
		db.exec("update profiles set raw_json='{}'");
		insertTestTweet(db, { id: "contact", authorProfileId: "legacy" });
	});
	const db = localWithProvenSelf();
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});
