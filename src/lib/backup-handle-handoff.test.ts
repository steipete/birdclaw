// @vitest-environment node
import { expect, it } from "vitest";
import {
	insertTestAccount,
	insertTestProfile,
	insertTestTweet,
	useTestHome,
} from "../test/test-home";
import {
	exportBackup,
	getBackupDatabaseFingerprint,
	importBackup,
} from "./backup";
import { syncIdentitySearchIndexForProfileIds } from "./identity-search-index";
import { recordProfileSnapshot } from "./profile-history";
import type { Database } from "./sqlite";

const home = useTestHome();
const older = "2026-04-01T00:00:00.000Z";
const newer = "2026-08-01T00:00:00.000Z";

function profile(db: Database, user: number, handle: string, seen?: string) {
	const id = `profile_user_${user}`;
	insertTestProfile(db, {
		id,
		handle,
		displayName: `Name for ${handle}`,
		bio: `Bio for ${handle}`,
		rawJson: JSON.stringify({ id: String(user), username: handle }),
	});
	if (seen) recordProfileSnapshot(db, id, "test", seen);
}

async function handoff(seed?: (db: Database) => void) {
	const h = home();
	const repoPath = h.makeTempDir();
	profile(h.db, 1, "alternative");
	profile(h.db, 2, "taken", newer);
	seed?.(h.db);
	await exportBackup({ db: h.db, repoPath });
	const db = h.switchHome().db;
	profile(db, 1, "taken", older);
	insertTestTweet(db, { id: "local-only", authorProfileId: "profile_user_1" });
	syncIdentitySearchIndexForProfileIds(db, ["profile_user_1"]);
	return { db, repoPath };
}

it("resolves a dated handoff without letting an earlier prepared row reclaim the handle", async () => {
	const { db, repoPath } = await handoff();
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select id, handle, display_name, bio from profiles order by id")
			.all(),
	).toEqual([
		{
			id: "profile_user_1",
			handle: "alternative",
			display_name: "Name for alternative",
			bio: "Bio for alternative",
		},
		{
			id: "profile_user_2",
			handle: "taken",
			display_name: "Name for taken",
			bio: "Bio for taken",
		},
	]);
	expect(
		db
			.prepare("select author_profile_id from tweets where id='local-only'")
			.get(),
	).toEqual({ author_profile_id: "profile_user_1" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		db
			.prepare(
				"select profile_id, value from identity_search_index where kind='profile_handle' order by profile_id",
			)
			.all(),
	).toEqual([
		{ profile_id: "profile_user_1", value: "alternative" },
		{ profile_id: "profile_user_2", value: "taken" },
	]);
});

it("settles a chain, keeping the name, empty bio and counts from the same observation", async () => {
	const { db, repoPath } = await handoff((remote) => {
		remote.exec(
			"update profiles set bio='', followers_count=2 where id='profile_user_1'",
		);
		profile(remote, 3, "second", "2026-09-01T00:00:00.000Z");
	});
	profile(db, 2, "second", older);
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select id,handle,display_name,bio,followers_count,json_extract(raw_json,'$.username') as raw_handle from profiles order by id",
			)
			.all(),
	).toEqual([
		{
			id: "profile_user_1",
			handle: "alternative",
			display_name: "Name for alternative",
			bio: "",
			followers_count: 2,
			raw_handle: "alternative",
		},
		{
			id: "profile_user_2",
			handle: "taken",
			display_name: "Name for taken",
			bio: "Bio for taken",
			followers_count: 10,
			raw_handle: "taken",
		},
		{
			id: "profile_user_3",
			handle: "second",
			display_name: "Name for second",
			bio: "Bio for second",
			followers_count: 10,
			raw_handle: "second",
		},
	]);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		db
			.prepare(
				"select profile_id,handle,last_seen_at from profile_snapshots where last_seen_at=? order by profile_id",
			)
			.all(older),
	).toEqual([
		{ profile_id: "profile_user_1", handle: "taken", last_seen_at: older },
		{ profile_id: "profile_user_2", handle: "second", last_seen_at: older },
	]);
});

it("keeps the same placeholder when the fallback handle is still held by a third profile", async () => {
	const { db, repoPath } = await handoff((remote) => {
		remote.exec(
			"update profiles set bio='Works at @blue' where id='profile_user_1'",
		);
	});
	profile(db, 3, "alternative", newer);
	db.exec("update profiles set bio='Now at @local' where id='profile_user_1'");
	recordProfileSnapshot(db, "profile_user_1", "test", older);
	const first = await importBackup({ db, repoPath });
	const handles = () =>
		db.prepare("select handle from profiles order by id").all();
	expect(handles()).toEqual([
		{ handle: expect.stringMatching(/^birdclaw_stale_/) },
		{ handle: "taken" },
		{ handle: "alternative" },
	]);
	const before = handles();
	const entities = () =>
		db
			.prepare(
				"select profile_id,kind,value,last_seen_at from profile_bio_entities order by profile_id,kind,value",
			)
			.all();
	const previous = entities();
	expect(previous).toContainEqual(expect.objectContaining({ value: "@local" }));
	const second = await importBackup({ db, repoPath });
	expect(handles()).toEqual(before);
	expect(entities()).toEqual(previous);
	expect(second.fingerprint).toEqual(first.fingerprint);
});

function messages(db: Database, name: string, user: string, direction: string) {
	insertTestAccount(db, {
		id: "primary",
		handle: `@${name}`,
		externalUserId: user,
	});
	insertTestProfile(db, {
		id: "profile_me",
		handle: name,
		rawJson: JSON.stringify({ id: user }),
	});
	db.exec(`insert into dm_conversations(id,account_id,participant_profile_id,title,last_message_at) values('shared','primary','profile_user_1','Chat','2026-01-01');
		insert into dm_messages(id,conversation_id,sender_profile_id,text,created_at,direction)
		values('message','shared','profile_me','Message','2026-01-01','${direction}')`);
}

it("leaves a shared conversation under its original account and direction after owner translation", async () => {
	const { db, repoPath } = await handoff((remote) =>
		messages(remote, "remote", "42", "inbound"),
	);
	messages(db, "local", "33", "outbound");
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/Nothing was changed/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
	expect(
		db
			.prepare(
				"select a.external_user_id, m.direction, m.sender_profile_id from dm_messages m join dm_conversations c on m.conversation_id=c.id join accounts a on a.id=c.account_id",
			)
			.get(),
	).toEqual({
		external_user_id: "33",
		direction: "outbound",
		sender_profile_id: "profile_me",
	});
});

it.each(["contradictory raw ID", "undated alias", "conflicting follow ID"])(
	"keeps rollback for %s",
	async (reason) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestProfile(remote, {
				id: "alias",
				handle: "friend",
				rawJson: '{"id":"3"}',
			});
			if (reason !== "undated alias")
				recordProfileSnapshot(remote, "alias", "test", newer);
		});
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "original",
			rawJson: reason === "contradictory raw ID" ? '{"id":"99"}' : '{"id":"3"}',
		});
		if (reason === "conflicting follow ID")
			db.exec(
				"insert into follow_edges values('local','following','profile_user_3','99','test',1,'2025','2025',null,'2025')",
			);
		const before = getBackupDatabaseFingerprint(db);
		await expect(importBackup({ db, repoPath })).rejects.toThrow(
			/Nothing was changed/,
		);
		expect(getBackupDatabaseFingerprint(db)).toEqual(before);
		expect(
			db
				.prepare(
					"select count(*) as n from profile_snapshots where profile_id='profile_user_3'",
				)
				.get(),
		).toEqual({ n: 0 });
	},
);

it("keeps a blocked claim from replacing the name and bio on replay", async () => {
	const { db, repoPath } = await handoff((remote) => {
		profile(remote, 3, "claimed", newer);
		profile(remote, 5, "user5", newer);
	});
	profile(db, 3, "original", older);
	profile(db, 4, "claimed", "2026-11-01T00:00:00.000Z");
	profile(db, 5, "user5", older);
	db.exec(
		"update profiles set followers_count=100, bio='old @org' where id='profile_user_5'",
	);
	recordProfileSnapshot(db, "profile_user_5", "test", older);
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		db
			.prepare(
				"select handle,display_name,bio from profiles where id='profile_user_3'",
			)
			.get(),
	).toEqual({
		handle: "original",
		display_name: "Name for original",
		bio: "Bio for original",
	});
	expect(
		db
			.prepare("select followers_count from profiles where id='profile_user_5'")
			.get(),
	).toEqual({ followers_count: 10 });
});

it("settles a swap before writing either profile and prefers a real handle over an undated placeholder", async () => {
	const { db, repoPath } = await handoff((remote) => {
		profile(remote, 3, "right", newer);
		profile(remote, 4, "left", newer);
		profile(remote, 5, "real");
	});
	profile(db, 3, "left", older);
	profile(db, 4, "right", older);
	profile(db, 5, "birdclaw_stub_prior");
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select handle from profiles where id>='profile_user_3' order by id",
			)
			.all(),
	).toEqual([{ handle: "right" }, { handle: "left" }, { handle: "real" }]);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("can import a separate conversation from another owner using the same account key", async () => {
	const { db, repoPath } = await handoff((remote) => {
		messages(remote, "remote", "42", "outbound");
		remote.exec(
			"update dm_messages set conversation_id='other',id='other-message'; update dm_conversations set id='other'",
		);
	});
	messages(db, "local", "33", "outbound");
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		db
			.prepare(
				"select m.sender_profile_id, a.external_user_id, m.direction from dm_messages m join dm_conversations c on c.id=m.conversation_id join accounts a on c.account_id=a.id order by a.external_user_id",
			)
			.all(),
	).toEqual([
		{
			external_user_id: "33",
			sender_profile_id: "profile_me",
			direction: "outbound",
		},
		{
			external_user_id: "42",
			sender_profile_id: "profile_user_42",
			direction: "outbound",
		},
	]);
});

it("never rewrites local-only references during replay of a rejected handle claim", async () => {
	const { db, repoPath } = await handoff((remote) => {
		profile(remote, 3, "protected", newer);
	});
	profile(db, 3, "current", older);
	profile(db, 4, "protected", "2026-12-01T00:00:00.000Z");
	insertTestProfile(db, {
		id: "local_alias",
		handle: "friend",
		rawJson: '{"id":"3"}',
	});
	insertTestTweet(db, { id: "alias-post", authorProfileId: "local_alias" });
	db.exec(
		`insert into follow_edges values('local','following','profile_user_3','99','test',1,'2025','2025',null,'2025')`,
	);
	const first = await importBackup({ db, repoPath });
	const second = await importBackup({ db, repoPath });
	expect(db.prepare("select external_user_id from follow_edges").get()).toEqual(
		{ external_user_id: "99" },
	);
	expect(second.fingerprint).toEqual(first.fingerprint);
});

it("handles a separate dated alias with a bio", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestProfile(remote, {
			id: "friend",
			handle: "friend",
			rawJson: '{"id":"3"}',
			bio: "Working at @example",
		});
		recordProfileSnapshot(remote, "friend", "test", newer);
	});
	const first = await importBackup({ db, repoPath });
	const history = () =>
		db
			.prepare(
				"select profile_id,source,raw_json,last_seen_at from profile_snapshots where profile_id='profile_user_3'",
			)
			.get();
	const returned = history();
	expect(returned).toMatchObject({ source: "test", last_seen_at: newer });
	const second = await importBackup({ db, repoPath });
	expect(history()).toEqual(returned);
	expect(second.fingerprint).toEqual(first.fingerprint);
});
