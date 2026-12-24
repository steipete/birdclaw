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
import { BackupSource } from "./backup-identity";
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
		// The original schema 8 backup has no selfUserId. Only its default account proves ownership.
		const file = join(first, "manifest.json");
		const manifest = JSON.parse(readFileSync(file, "utf8"));
		delete manifest.selfUserId;
		writeFileSync(file, JSON.stringify(manifest));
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
	db.exec(`update profiles set raw_json='{"id":"1","pinned_tweet_id":"pin"}';
		insert into follow_edges values ('primary','followers','profile_user_2','3','test',1,'2025','2025',null,'2025')`);
	await importBackup({ db, repoPath });
	expect(db.prepare("select external_user_id from follow_edges").get()).toEqual(
		{ external_user_id: "3" },
	);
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
it("detects a self reference even without an incoming profile row", async () => {
	const repoPath = await archive((db) =>
		insertTestTweet(db, { id: "unknown", authorProfileId: "profile_me" }),
	);
	const db = localWithProvenSelf();
	await expect(importBackup({ db, repoPath })).rejects.toThrow(/numeric X ID/);
});
it("replays a proven same-owner import without changing the fingerprint", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, {
			id: "primary",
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
			id: "profile_user_3",
			handle: "third",
			rawJson: '{"id":"3"}',
		});
		snapshot(db, "profile_user_1");
		insertTestTweet(db, {
			id: "foreign",
			authorProfileId: "profile_me",
			text: "profile_me",
		});
		insertTestTweet(db, { id: "third", authorProfileId: "profile_user_3" });
		db.exec(`update tweets set media_json='[{"url":"https://example.com/profile_me.jpg","type":"photo"}]' where id='foreign';
		insert into dm_conversations values('chat','primary','profile_user_3','title','accepted','2025',0,0);
		insert into dm_messages values('out','chat','profile_me','profile_me','2025','outbound',0,1);
		insert into dm_messages values('in','chat','profile_user_3','reply','2025','inbound',0,0);
		insert into tweet_collections(account_id,tweet_id,kind,source,raw_json,updated_at) values ('primary','foreign','likes','test','{"id":"foreign","author_id":"2"}','2025'),('primary','third','bookmarks','test','{"id":"third","author_id":"3"}','2025');
		insert into link_occurrences values('dm','out',0,'https://t.co/test','primary','chat','outbound','2025');
		insert into blocks values('primary','profile_me','test','2025');
		insert into follow_snapshots(id,account_id,direction,source,status,started_at,completed_at) values ('follow_snapshot_archive_primary_followers','primary','followers','test','complete','2025','2025');
		insert into follow_snapshot_members values('follow_snapshot_archive_primary_followers','profile_me','2',0);
		insert into follow_events values('event','primary','followers','profile_me','2','added','2026','follow_snapshot_archive_primary_followers');
		insert into follow_edges values('primary','followers','profile_me','2','test',1,'2025','2025',null,'2025');
		insert into mutes values('primary','profile_me','test','2025');
		insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at) values('primary','list','name','profile_me','2','test','2025','2025');
		insert into x_list_members values('primary','list','profile_me','2','test',1,'2025','2025',null,'{}','2025');
		insert into profile_affiliations(subject_profile_id, organization_profile_id,source,first_seen_at,last_seen_at,updated_at) values ('profile_me','profile_user_1','test','2025','2025','2025'),('profile_user_1','profile_me','test','2025','2025','2025');
		insert into profile_bio_entities values ('profile_me','url','https://example.org','test',1,'2025','2025','{}');
		insert into ai_scores values ('profile','profile_me','test',1,'','','2026');
		insert into fxtwitter_observations values ('test','k','profile','profile_me','https://example.com','2026','2026',1,'f');
		insert into tweet_actions values ('act','primary','foreign','reply','body','2025');
		insert into dm_conversations values('odd','primary','profile_me','title','accepted','2025',0,0);
		update profile_snapshots set affiliations_json='[{"organizationProfileId":"profile_me"}]';
		`);
		snapshot(db, "profile_me");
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
	expect(acct.id).toBe("account_x_2");
	for (const [table, column] of [
		["profiles", "id"],
		["profile_snapshots", "profile_id"],
		["profile_affiliations", "subject_profile_id"],
		["profile_affiliations", "organization_profile_id"],
		["profile_bio_entities", "profile_id"],
		["mutes", "profile_id"],
		["blocks", "profile_id"],
		["x_lists", "owner_profile_id"],
		["x_list_members", "profile_id"],
		["follow_edges", "profile_id"],
		["follow_events", "profile_id"],
		["dm_conversations", "participant_profile_id"],
		["ai_scores", "entity_id"],
		["fxtwitter_observations", "item_id"],
	]) {
		expect(
			db
				.prepare(
					`select count(*) as n from ${table} where ${column} = 'profile_user_2'`,
				)
				.get(),
		).toEqual({ n: 1 });
	}
	expect(
		db
			.prepare(
				"select json_extract(affiliations_json,'$[0].organizationProfileId') as id from profile_snapshots where profile_id='profile_user_1'",
			)
			.get(),
	).toEqual({ id: "profile_user_2" });
	for (const table of [
		"dm_conversations",
		"link_occurrences",
		"tweet_collections",
		"blocks",
		"mutes",
		"tweet_actions",
		"x_lists",
		"x_list_members",
		"follow_edges",
		"follow_events",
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
	const first = getBackupDatabaseFingerprint(db);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(first);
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
	insertTestProfile(db, { id: "legacy", handle: "old", rawJson: '{"id":"2"}' });
	insertTestTweet(db, { id: "local-only", authorProfileId: "legacy" });
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select author_profile_id from tweets where id='local-only'")
			.get(),
	).toEqual({ author_profile_id: "legacy" });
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
		/contradictory/,
	);
});

it.each(["source", "destination"])(
	"refuses a colliding key without a numeric ID in the %s",
	async (side) => {
		const repoPath = await archive((db) => {
			insertTestAccount(db, {
				id: "primary",
				externalUserId: side === "source" ? null : "2",
			});
			insertTestProfile(db, {
				id: "profile_me",
				handle: "other",
				rawJson: '{"id":"2"}',
			});
		});
		const db = localWithProvenSelf();
		if (side === "destination")
			db.exec("update accounts set external_user_id=null");
		const before = getBackupDatabaseFingerprint(db);
		await expect(importBackup({ db, repoPath })).rejects.toThrow(
			/unproven account key/,
		);
		expect(getBackupDatabaseFingerprint(db)).toEqual(before);
	},
);

it("requires destination proof only when the source actually uses self", async () => {
	const repoPath = await archive((db) => {
		insertTestAccount(db, { externalUserId: "2" });
		insertTestTweet(db, { authorProfileId: "profile_me" });
	});
	const db = localWithProvenSelf();
	db.exec("update accounts set external_user_id='9'");
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/contradictory in the destination/,
	);
});

it("treats conflicting raw self IDs as unknown regardless of row order", async () => {
	const db = localWithProvenSelf();
	const repoPath = home().makeTempDir();
	const { manifest } = await exportBackup({ db, repoPath });
	delete manifest.selfUserId;
	const source = new BackupSource();
	for (const id of ["2", "3"])
		source.observe("profiles", {
			id: "profile_me",
			raw_json: JSON.stringify({ id }),
		});
	expect(() => source.prepare(db, manifest, repoPath)).toThrow(/contradictory/);
});
