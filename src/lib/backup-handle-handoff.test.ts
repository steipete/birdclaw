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
import { syncProfileBioEntitiesForProfileId } from "./profile-bio-entities";
import { recordProfileSnapshot } from "./profile-history";
import { HANDLE_COLLISION_WHERE_SQL } from "./profile-identity";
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

async function expectRollback(db: Database, repoPath: string) {
	const before = getBackupDatabaseFingerprint(db);
	await expect(importBackup({ db, repoPath })).rejects.toThrow(
		/Nothing was changed/,
	);
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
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
	await expectRollback(db, repoPath);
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
		await expectRollback(db, repoPath);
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
		// Unrelated profiles keep ordinary merge behavior instead of full-state overwrite.
	).toEqual({ followers_count: 100 });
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

it.each([
	["2026-09-01T00:00:00.000Z", newer],
	["2026-11-01T00:00:00Z", "2026-11-01T00:00:00.500Z"],
])(
	"protects local references on replay with history at %s and a rejected claim at %s",
	async (prior, claim) => {
		const { db, repoPath } = await handoff((remote) => {
			profile(remote, 3, "protected", claim);
		});
		profile(db, 3, "protected", prior);
		db.exec("delete from profiles where id='profile_user_3'");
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
		expect(
			db.prepare("select external_user_id from follow_edges").get(),
		).toEqual({ external_user_id: "99" });
		expect(
			db
				.prepare("select author_profile_id from tweets where id='alias-post'")
				.get(),
		).toEqual({ author_profile_id: "local_alias" });
		expect(second.fingerprint).toEqual(first.fingerprint);
	},
);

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

it.each(["follow", "snapshot", "newer local alias", "unproven alias"])(
	"keeps the original DM and both identity sources intact for %s conflicts",
	async (conflict) => {
		function friend(db: Database, remote: boolean) {
			insertTestAccount(db, {
				id: "primary",
				handle: "@owner",
				externalUserId: "88",
			});
			insertTestProfile(db, {
				id: "friend",
				handle: remote ? "remote" : "local",
				rawJson: !remote && conflict === "unproven alias" ? "{}" : '{"id":"3"}',
			});
			recordProfileSnapshot(
				db,
				"friend",
				"test",
				remote
					? newer
					: conflict === "newer local alias"
						? "2026-11-01T00:00:00.000Z"
						: older,
			);
			if (conflict === "follow")
				db.prepare(
					"insert into follow_edges values('primary','following','friend',?,'test',1,'2025','2025',null,'2025')",
				).run(remote ? "3" : "99");
			if (conflict === "snapshot" && !remote)
				db.exec(
					`update profile_snapshots set raw_json='{"id":"99"}' where profile_id='friend'`,
				);
		}
		const { db, repoPath } = await handoff((remote) => friend(remote, true));
		friend(db, false);
		db.exec(`insert into dm_conversations(id,account_id,participant_profile_id,title,last_message_at)
			values('chat','primary','friend','Chat','2026-01-01');
			insert into dm_messages(id,conversation_id,sender_profile_id,text,created_at,direction)
			values('local-only','chat','friend','Hi','2026-01-01','inbound')`);
		await expectRollback(db, repoPath);
		expect(
			db.prepare("select sender_profile_id from dm_messages").get(),
		).toEqual({ sender_profile_id: "friend" });
	},
);

it.each(["local", "incoming"])(
	"rejects the %s snapshot dated by a different user",
	async (side) => {
		function poison(db: Database) {
			db.exec(
				`update profile_snapshots set raw_json='{"id":"99"}' where handle='taken'`,
			);
		}
		const { db, repoPath } = await handoff((remote) => {
			if (side === "incoming") poison(remote);
		});
		if (side === "local") poison(db);
		await expectRollback(db, repoPath);
		expect(
			db.prepare("select id from profiles where handle='taken'").get(),
		).toEqual({ id: "profile_user_1" });
	},
);

it("compares the instants of snapshot dates with different fractional precision", async () => {
	const { db, repoPath } = await handoff((remote) =>
		profile(remote, 3, "held", "2026-11-01T00:00:00.500Z"),
	);
	profile(db, 4, "held", "2026-11-01T00:00:00Z");
	const first = await importBackup({ db, repoPath });
	expect(
		db.prepare("select id from profiles where handle='held'").get(),
	).toEqual({ id: "profile_user_3" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("keeps a rejected bio searchable as history only, including after replay", async () => {
	function bio(db: Database, handle: string, date: string) {
		profile(db, 3, handle);
		db.prepare("update profiles set bio=? where id='profile_user_3'").run(
			"At @" + handle,
		);
		recordProfileSnapshot(db, "profile_user_3", "test", date);
		syncProfileBioEntitiesForProfileId(db, "profile_user_3");
		db.prepare(
			"update profile_bio_entities set first_seen_at=?,last_seen_at=?",
		).run(date, date);
	}
	const { db, repoPath } = await handoff((remote) =>
		bio(remote, "blocked", newer),
	);
	bio(db, "current", older);
	profile(db, 4, "blocked", "2026-11-01T00:00:00.000Z");
	const first = await importBackup({ db, repoPath });
	const current = () =>
		db
			.prepare(
				"select value from identity_search_index where profile_id='profile_user_3' and kind='bio_handle'",
			)
			.all();
	expect(current()).toEqual([{ value: "@current" }]);
	expect(
		db
			.prepare(
				"select is_active from profile_bio_entities where profile_id='profile_user_3' and value='@blocked'",
			)
			.get(),
	).toEqual({ is_active: 0 });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(current()).toEqual([{ value: "@current" }]);
});

it.each(["birdclaw_stub_1", "user_1", "birdclaw_stale_1"])(
	"still enriches a blocked %s and rekeys a proven alias on a successful first pass",
	async (stub) => {
		const h = home();
		const repoPath = h.makeTempDir();
		profile(h.db, 1, "claimed");
		await exportBackup({ db: h.db, repoPath });
		const db = h.switchHome().db;
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: stub,
			displayName: stub,
			bio: "",
		});
		profile(db, 2, "claimed", newer);
		insertTestProfile(db, {
			id: "alias",
			handle: "old",
			rawJson: '{"id":"1"}',
		});
		insertTestTweet(db, { id: "local", authorProfileId: "alias" });
		await importBackup({ db, repoPath });
		expect(
			db
				.prepare(
					"select handle,display_name,bio from profiles where id='profile_user_1'",
				)
				.get(),
		).toEqual({
			handle: stub,
			display_name: "Name for claimed",
			bio: "Bio for claimed",
		});
		expect(
			db.prepare("select author_profile_id from tweets where id='local'").get(),
		).toEqual({ author_profile_id: "profile_user_1" });
	},
);

it.each(["ordinary merge", "retry"])(
	"deactivates the older alias bio during %s",
	async (mode) => {
		function alias(db: Database) {
			insertTestProfile(db, {
				id: "friend",
				handle: "past",
				rawJson: '{"id":"3"}',
				bio: "Works at @oldorg",
			});
			recordProfileSnapshot(db, "friend", "test", older);
			syncProfileBioEntitiesForProfileId(db, "friend");
		}
		async function ordinary() {
			const h = home();
			const repoPath = h.makeTempDir();
			alias(h.db);
			await exportBackup({ db: h.db, repoPath });
			return { db: h.switchHome().db, repoPath };
		}
		const { db, repoPath } =
			mode === "retry" ? await handoff(alias) : await ordinary();
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "present",
			rawJson: '{"id":"3"}',
			bio: "Works at @neworg",
		});
		recordProfileSnapshot(db, "profile_user_3", "test", newer);
		syncProfileBioEntitiesForProfileId(db, "profile_user_3");
		await importBackup({ db, repoPath });
		const active = () =>
			db
				.prepare(
					"select value from identity_search_index where profile_id='profile_user_3' and kind='bio_handle'",
				)
				.all();
		expect(active()).toEqual([{ value: "@neworg" }]);
		await importBackup({ db, repoPath });
		expect(active()).toEqual([{ value: "@neworg" }]);
	},
);

it("does not treat an earlier local observation as a previous import", async () => {
	const h = home();
	const repoPath = h.makeTempDir();
	profile(h.db, 3, "claimed", newer);
	await exportBackup({ db: h.db, repoPath });
	const db = h.switchHome().db;
	profile(db, 3, "claimed", newer);
	db.exec("delete from profiles where id='profile_user_3'");
	profile(db, 3, "current", older);
	profile(db, 4, "claimed", "2026-11-01T00:00:00.000Z");
	insertTestProfile(db, {
		id: "alias",
		handle: "elsewhere",
		rawJson: '{"id":"3"}',
	});
	insertTestTweet(db, { id: "alias-tweet", authorProfileId: "alias" });
	await importBackup({ db, repoPath });
	expect(
		db
			.prepare("select author_profile_id from tweets where id='alias-tweet'")
			.get(),
	).toEqual({ author_profile_id: "profile_user_3" });
});

it("preserves local edits after a retry and still imports missing rows from the same archive", async () => {
	const { db, repoPath } = await handoff((remote) =>
		insertTestTweet(remote, {
			id: "remote-only",
			authorProfileId: "profile_user_2",
		}),
	);
	await importBackup({ db, repoPath });
	db.exec(
		"delete from tweets where id='remote-only'; update profiles set bio='Newer local bio' where id='profile_user_2'",
	);
	recordProfileSnapshot(
		db,
		"profile_user_2",
		"test",
		"2026-12-01T00:00:00.000Z",
	);
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select bio from profiles where id='profile_user_2'").get(),
	).toEqual({ bio: "Newer local bio" });
	expect(
		db
			.prepare("select author_profile_id from tweets where id='remote-only'")
			.get(),
	).toEqual({ author_profile_id: "profile_user_2" });
});

it.each(["account", "tweet", "List"])(
	"rolls back before overwriting a shared %s key with different ownership",
	async (kind) => {
		function add(db: Database, incoming: boolean) {
			const owner = incoming ? "2" : "1";
			if (kind === "account") {
				insertTestAccount(db, {
					id: "primary",
					handle: "@same",
					externalUserId: "33",
				});
				if (!incoming) db.exec("update accounts set external_user_id=null");
				insertTestProfile(db, {
					id: "profile_me",
					handle: "same",
					rawJson: '{"id":"33"}',
				});
			} else if (kind === "tweet") {
				insertTestTweet(db, {
					id: "shared",
					authorProfileId: "profile_user_" + owner,
				});
			} else {
				db.prepare(`insert into x_lists(account_id,list_id,name,owner_profile_id,owner_external_user_id,source,lists_synced_at,updated_at)
					values('primary','shared','List',?,?,'test','2026','2026')`).run(
					"profile_user_" + owner,
					owner,
				);
			}
		}
		const { db, repoPath } = await handoff((remote) => add(remote, true));
		add(db, false);
		await expectRollback(db, repoPath);
		expect(
			db
				.prepare(
					"select 1 from sync_cache where cache_key='backup:handle-handoff:v1'",
				)
				.get(),
		).toBeUndefined();
	},
);

it("does not redate employees when a dated organization alias is rekeyed", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestProfile(remote, {
			id: "org_alias",
			handle: "org",
			rawJson: '{"id":"3"}',
		});
		recordProfileSnapshot(remote, "org_alias", "test", newer);
		profile(remote, 4, "employee", newer);
		remote.exec(`insert into profile_affiliations(subject_profile_id,organization_profile_id,organization_name,organization_handle,label,source,is_active,first_seen_at,last_seen_at,raw_json,updated_at)
			values('profile_user_4','org_alias','MyOrg','org','Employer','test',1,'2026-08-01','2026-08-01','{}','2026-08-01')`);
		syncProfileBioEntitiesForProfileId(remote, "profile_user_4");
		remote
			.prepare("update profile_bio_entities set first_seen_at=?,last_seen_at=?")
			.run(newer, newer);
	});
	const first = await importBackup({ db, repoPath });
	const second = await importBackup({ db, repoPath });
	expect(second.fingerprint).toEqual(first.fingerprint);
	expect(
		db
			.prepare(
				"select value, last_seen_at from profile_bio_entities where profile_id='profile_user_4' and value='@org' and is_active=1",
			)
			.get(),
	).toEqual({ value: "@org", last_seen_at: newer });
});

it("keeps an undated self alias from becoming foldable only after a second alias creates its target", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestAccount(remote, {
			id: "primary",
			handle: "@self",
			externalUserId: "33",
			isDefault: 1,
		});
		insertTestProfile(remote, {
			id: "profile_me",
			handle: "self",
			rawJson: '{"id":"33"}',
		});
		insertTestProfile(remote, {
			id: "friend",
			handle: "prior",
			rawJson: '{"id":"33"}',
		});
		recordProfileSnapshot(remote, "friend", "test", newer);
	});
	messages(db, "self", "33", "outbound");
	db.exec(
		"update accounts set is_default=1;insert into follow_edges values('primary','following','profile_me','99','test',1,'2025','2025',null,'2025')",
	);
	await expectRollback(db, repoPath);
	expect(
		db.prepare("select sender_profile_id,direction from dm_messages").get(),
	).toEqual({ sender_profile_id: "profile_me", direction: "outbound" });
});

it("refuses a receipt replay that would undo a local DM ownership change", async () => {
	const { db, repoPath } = await handoff((remote) => {
		messages(remote, "remote", "42", "inbound");
		remote.exec("update dm_messages set sender_profile_id='profile_user_1'");
	});
	insertTestAccount(db, {
		id: "primary",
		handle: "@local",
		externalUserId: "33",
		isDefault: 1,
	});
	insertTestProfile(db, {
		id: "profile_me",
		handle: "local",
		rawJson: '{"id":"33"}',
	});
	await importBackup({ db, repoPath });
	db.exec(
		"update dm_conversations set account_id='primary'; update dm_messages set sender_profile_id='profile_me',direction='outbound'",
	);
	await expectRollback(db, repoPath);
	expect(
		db.prepare("select sender_profile_id,direction from dm_messages").get(),
	).toEqual({ sender_profile_id: "profile_me", direction: "outbound" });
});

it("accepts a replay whose DM refers to the same contact through its original alias", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestAccount(remote, {
			id: "primary",
			handle: "@self",
			externalUserId: "33",
			isDefault: 1,
		});
		insertTestProfile(remote, {
			id: "friend",
			handle: "prior",
			rawJson: '{"id":"3"}',
		});
		recordProfileSnapshot(remote, "friend", "test", newer);
		remote.exec(`insert into dm_conversations(id,account_id,participant_profile_id,title,last_message_at) values('chat','primary','friend','Chat','2026-01-01');
			insert into dm_messages(id,conversation_id,sender_profile_id,text,created_at,direction) values('incoming','chat','friend','Message','2026-01-01','inbound')`);
	});
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		db
			.prepare("select sender_profile_id from dm_messages where id='incoming'")
			.get(),
	).toEqual({ sender_profile_id: "profile_user_3" });
});

it("keeps the shared unknown author of archive likes during a handoff", async () => {
	function unknown(db: Database) {
		insertTestProfile(db, {
			id: "profile_unknown",
			handle: "unknown",
			rawJson: "{}",
		});
	}
	const { db, repoPath } = await handoff((remote) => {
		unknown(remote);
		insertTestTweet(remote, {
			id: "liked",
			authorProfileId: "profile_unknown",
		});
	});
	unknown(db);
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		db.prepare("select author_profile_id from tweets where id='liked'").get(),
	).toEqual({ author_profile_id: "profile_unknown" });
});

it("replays an unproven contact without attaching its posts to any numeric ID", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestProfile(remote, {
			id: "old_contact",
			handle: "old_contact",
			rawJson: "{}",
		});
		insertTestTweet(remote, {
			id: "legacy-post",
			authorProfileId: "old_contact",
		});
	});
	const first = await importBackup({ db, repoPath });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
	expect(
		db
			.prepare("select author_profile_id from tweets where id='legacy-post'")
			.get(),
	).toEqual({ author_profile_id: "old_contact" });
});

it.each([
	["@held", "held"],
	["held", " @HELD "],
])(
	"uses the same handle key for %s and %s on replay",
	async (local, incoming) => {
		const { db, repoPath } = await handoff((remote) =>
			profile(remote, 3, incoming, newer),
		);
		profile(db, 3, "current", older);
		profile(db, 4, local, "2026-12-01T00:00:00.000Z");
		const first = await importBackup({ db, repoPath });
		expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
			first.fingerprint,
		);
		expect(
			db.prepare("select handle from profiles where id='profile_user_3'").get(),
		).toEqual({ handle: "current" });
	},
);

it("preserves populated fields on unrelated profiles during a handoff retry", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestProfile(remote, {
			id: "profile_user_5",
			handle: "bystander",
			displayName: "Bystander Newer",
			bio: "Updated bio",
			avatarUrl: null,
			rawJson: JSON.stringify({ id: "5", username: "bystander" }),
		});
		recordProfileSnapshot(remote, "profile_user_5", "test", newer);
	});
	insertTestProfile(db, {
		id: "profile_user_5",
		handle: "bystander",
		displayName: "Bystander Older",
		bio: "Older bio",
		avatarUrl: "https://example.invalid/avatar-5.png",
		rawJson: JSON.stringify({ id: "5", username: "bystander" }),
	});
	recordProfileSnapshot(db, "profile_user_5", "test", older);
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select handle, display_name, avatar_url from profiles where id='profile_user_5'",
			)
			.get(),
	).toEqual({
		handle: "bystander",
		display_name: "Bystander Newer",
		avatar_url: "https://example.invalid/avatar-5.png",
	});
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it.each(["numeric", "proven alias"])(
	"does not roll back a newer %s bio when the merged profile matches neither snapshot",
	async (source) => {
		const h = home();
		const a = h.makeTempDir();
		profile(h.db, 1, "alternative");
		profile(h.db, 2, "taken", source === "numeric" ? undefined : newer);

		const originalId = source === "numeric" ? "profile_user_2" : "friend";
		const canonicalId =
			source === "numeric" ? "profile_user_2" : "profile_user_3";
		if (source !== "numeric")
			insertTestProfile(h.db, {
				id: originalId,
				handle: "friend",
				rawJson: '{"id":"3","username":"friend"}',
			});
		h.db
			.prepare(
				"update profiles set bio='August', followers_count=100 where id=?",
			)
			.run(originalId);
		recordProfileSnapshot(h.db, originalId, "test", newer);
		insertTestTweet(h.db, {
			id: "restore-me",
			authorProfileId: "profile_user_2",
		});
		await exportBackup({ db: h.db, repoPath: a });

		const b = h.makeTempDir();
		const other = h.switchHome().db;
		profile(
			other,
			source === "numeric" ? 2 : 3,
			source === "numeric" ? "taken" : "friend",
		);
		other
			.prepare(
				"update profiles set bio='December', followers_count=10 where id=?",
			)
			.run(canonicalId);
		recordProfileSnapshot(
			other,
			canonicalId,
			"test",
			"2026-12-01T00:00:00.000Z",
		);
		await exportBackup({ db: other, repoPath: b });

		const db = h.switchHome().db;
		profile(db, 1, "taken", older);
		await importBackup({ db, repoPath: a });
		await importBackup({ db, repoPath: b });
		const state = () =>
			db
				.prepare("select bio, followers_count from profiles where id=?")
				.get(canonicalId);
		expect(state()).toEqual({ bio: "December", followers_count: 100 });
		db.exec("delete from tweets where id='restore-me'");
		await importBackup({ db, repoPath: a });
		expect(state()).toEqual({ bio: "December", followers_count: 100 });
		expect(
			db
				.prepare("select author_profile_id from tweets where id='restore-me'")
				.get(),
		).toEqual({ author_profile_id: "profile_user_2" });
	},
);

it("keeps replay protection for a recovered backup across an unrelated import", async () => {
	const h = home();
	const repoPath = h.makeTempDir();
	profile(h.db, 1, "alternative");
	profile(h.db, 2, "taken", newer);
	profile(h.db, 3, "claimed", newer);
	await exportBackup({ db: h.db, repoPath });

	const unrelatedDb = h.switchHome().db;
	const unrelatedRepo = h.makeTempDir();
	profile(unrelatedDb, 99, "disjoint", newer);
	await exportBackup({ db: unrelatedDb, repoPath: unrelatedRepo });

	const db = h.switchHome().db;
	profile(db, 1, "taken", older);
	profile(db, 3, "current", older);
	profile(db, 4, "claimed", "2026-12-01T00:00:00.000Z");
	insertTestTweet(db, { id: "local-only", authorProfileId: "profile_user_1" });
	syncIdentitySearchIndexForProfileIds(db, ["profile_user_1"]);

	await importBackup({ db, repoPath });
	const snapshot = () =>
		db
			.prepare(
				"select handle, display_name, bio from profiles where id='profile_user_3'",
			)
			.get();
	const dates = () =>
		db
			.prepare(
				"select observed_at from profile_snapshots where profile_id='profile_user_3' order by observed_at",
			)
			.all();
	const savedState = snapshot();
	const savedDates = dates();

	await importBackup({ db, repoPath: unrelatedRepo });
	await importBackup({ db, repoPath });
	expect(snapshot()).toEqual(savedState);
	expect(dates()).toEqual(savedDates);
	expect(
		db.prepare("select handle from profiles where id='profile_user_4'").get(),
	).toEqual({ handle: "claimed" });
});

it("routes an independent legacy handle collision through alias reconciliation", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestProfile(remote, {
			id: "legacy_user_3",
			handle: "held",
			displayName: "Legacy 3",
			rawJson: JSON.stringify({ id: "3", username: "held" }),
		});
		recordProfileSnapshot(remote, "legacy_user_3", "test", newer);
	});
	profile(db, 4, "held", "2026-12-01T00:00:00.000Z");
	const first = await importBackup({ db, repoPath });
	expect(
		db.prepare("select handle from profiles where id='profile_user_1'").get(),
	).toEqual({ handle: "alternative" });
	expect(
		db.prepare("select handle from profiles where id='profile_user_2'").get(),
	).toEqual({ handle: "taken" });
	expect(
		db.prepare("select handle from profiles where id='profile_user_4'").get(),
	).toEqual({ handle: "held" });
	expect(
		(
			db
				.prepare("select handle from profiles where id='profile_user_3'")
				.get() as { handle: string }
		).handle,
	).toMatch(/^birdclaw_stale_/);
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("preserves populated fields when an unrelated profile renames during a handoff retry", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestProfile(remote, {
			id: "profile_user_5",
			handle: "renamed",
			displayName: "Bystander Newer",
			bio: "Updated bio",
			avatarUrl: null,
			rawJson: JSON.stringify({ id: "5", username: "renamed" }),
		});
		remote.exec(
			"update profiles set followers_count=10 where id='profile_user_5'",
		);
		recordProfileSnapshot(remote, "profile_user_5", "test", newer);
	});
	insertTestProfile(db, {
		id: "profile_user_5",
		handle: "bystander",
		displayName: "Bystander Older",
		bio: "Older bio",
		avatarUrl: "https://example.invalid/avatar-5.png",
		rawJson: JSON.stringify({ id: "5", username: "bystander" }),
	});
	db.exec("update profiles set followers_count=100 where id='profile_user_5'");
	recordProfileSnapshot(db, "profile_user_5", "test", older);
	const first = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select handle, display_name, avatar_url, followers_count from profiles where id='profile_user_5'",
			)
			.get(),
	).toEqual({
		handle: "renamed",
		display_name: "Bystander Newer",
		avatar_url: "https://example.invalid/avatar-5.png",
		followers_count: 100,
	});
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it("replays an unproven colliding alias and survives A -> B -> A when B renames it", async () => {
	const h = home();
	const repoPath = h.makeTempDir();
	profile(h.db, 1, "alternative");
	profile(h.db, 2, "taken", newer);
	insertTestProfile(h.db, {
		id: "legacy_x",
		handle: "held",
		displayName: "Legacy X",
		rawJson: "{}",
	});
	await exportBackup({ db: h.db, repoPath });

	// Backup B is built in its own isolated home so it never aliases destination `db`.
	const dbB = h.switchHome().db;
	const repoB = h.makeTempDir();
	insertTestProfile(dbB, {
		id: "legacy_x",
		handle: "renamed_legacy",
		displayName: "Legacy X B",
		rawJson: "{}",
	});
	await exportBackup({ db: dbB, repoPath: repoB });

	const db = h.switchHome().db;
	profile(db, 1, "taken", older);
	profile(db, 4, "held", "2026-12-01T00:00:00.000Z");
	insertTestTweet(db, { id: "local-only", authorProfileId: "profile_user_1" });
	syncIdentitySearchIndexForProfileIds(db, ["profile_user_1"]);

	const first = await importBackup({ db, repoPath });
	const assigned = (
		db.prepare("select handle from profiles where id='legacy_x'").get() as {
			handle: string;
		}
	).handle;
	expect(assigned).toMatch(/^birdclaw_stale_/);
	expect(
		db.prepare("select handle from profiles where id='profile_user_4'").get(),
	).toEqual({ handle: "held" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);

	await importBackup({ db, repoPath: repoB });
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select handle from profiles where id='legacy_x'").get(),
	).toEqual({ handle: "renamed_legacy" });
});

it("rolls back when a newer proven alias would displace a numeric profile already in matched", async () => {
	const { db, repoPath } = await handoff((remote) => {
		profile(remote, 4, "different", "2026-02-01T00:00:00.000Z");
		insertTestProfile(remote, {
			id: "legacy_user_3",
			handle: "held",
			displayName: "Legacy 3",
			rawJson: JSON.stringify({ id: "3", username: "held" }),
		});
		recordProfileSnapshot(remote, "legacy_user_3", "test", newer);
	});
	profile(db, 4, "held", older);
	await expectRollback(db, repoPath);
	expect(
		db.prepare("select handle from profiles where id='profile_user_4'").get(),
	).toEqual({ handle: "held" });
});

it("keeps using idx_profiles_handle_lower for normalized handle collision lookups", () => {
	const { db } = home();
	const plan = db
		.prepare(
			`explain query plan select id, handle, raw_json from profiles where ${HANDLE_COLLISION_WHERE_SQL} order by id`,
		)
		.all("held", "held", "held", "profile_user_1") as Array<{ detail: string }>;
	expect(
		plan.some((row) => row.detail.includes("idx_profiles_handle_lower")),
	).toBe(true);
});

it("does not fold a conflicting local legacy alias for an uncontested profile during retry", async () => {
	const { db, repoPath } = await handoff((remote) => {
		profile(remote, 3, "other", newer);
	});
	profile(db, 3, "old_other", older);
	insertTestProfile(db, {
		id: "legacy_3",
		handle: "alias_3",
		rawJson: JSON.stringify({ id: "3", username: "alias_3" }),
	});
	db.exec(
		"insert into accounts(id,name,handle,external_user_id,transport,is_default,created_at) values('local','Local','me','999','bird',1,'2026-01-01');" +
			"insert into dm_conversations values('dm1','local','legacy_3','DM','accepted','2026-01-01',0,0);" +
			"insert into dm_messages values('m1','dm1','legacy_3','hi','2026-01-01','inbound',0,0);" +
			"insert into follow_edges values('local','following','legacy_3','99','test',1,'2025','2025',null,'2025');",
	);
	const first = await importBackup({ db, repoPath });
	expect(
		db.prepare("select sender_profile_id from dm_messages where id='m1'").get(),
	).toEqual({ sender_profile_id: "legacy_3" });
	expect(
		db
			.prepare(
				"select external_user_id from follow_edges where profile_id='legacy_3'",
			)
			.get(),
	).toEqual({ external_user_id: "99" });
	expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
		first.fingerprint,
	);
});

it.each([" held ", "\u00a0held\u00a0"])(
	"keeps matching identical padded handle %j during retry",
	async (padded) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestProfile(remote, {
				id: "legacy_user_3",
				handle: padded,
				displayName: "Legacy 3",
				rawJson: JSON.stringify({ id: "3", username: padded }),
			});
			recordProfileSnapshot(remote, "legacy_user_3", "test", newer);
		});
		profile(db, 4, padded, "2026-12-01T00:00:00.000Z");
		const first = await importBackup({ db, repoPath });
		expect(
			db.prepare("select handle from profiles where id='profile_user_4'").get(),
		).toEqual({ handle: padded });
		expect(
			(
				db
					.prepare("select handle from profiles where id='profile_user_3'")
					.get() as { handle: string }
			).handle,
		).toMatch(/^birdclaw_stale_/);
		expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
			first.fingerprint,
		);
	},
);

it("blocks a proven legacy alias from colliding with a padded local handle", async () => {
	const { db, repoPath } = await handoff((remote) => {
		insertTestProfile(remote, {
			id: "legacy_user_3",
			handle: "held",
			displayName: "Legacy 3",
			rawJson: JSON.stringify({ id: "3", username: "held" }),
		});
		recordProfileSnapshot(remote, "legacy_user_3", "test", newer);
	});
	profile(db, 4, "\u00a0held\u00a0", "2026-12-01T00:00:00.000Z");
	await expectRollback(db, repoPath);
	expect(
		db.prepare("select handle from profiles where id='profile_user_4'").get(),
	).toEqual({ handle: "\u00a0held\u00a0" });
});

it.each(["@held", " @HELD "])(
	"normalizes legacy alias %s against local held via profileHandleKey",
	async (aliasHandle) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestProfile(remote, {
				id: "legacy_user_3",
				handle: aliasHandle,
				displayName: "Legacy 3",
				rawJson: JSON.stringify({ id: "3", username: aliasHandle }),
			});
			recordProfileSnapshot(remote, "legacy_user_3", "test", newer);
		});
		profile(db, 4, "held", "2026-12-01T00:00:00.000Z");
		const first = await importBackup({ db, repoPath });
		expect(
			db.prepare("select handle from profiles where id='profile_user_4'").get(),
		).toEqual({ handle: "held" });
		expect(
			(
				db
					.prepare("select handle from profiles where id='profile_user_3'")
					.get() as { handle: string }
			).handle,
		).toMatch(/^birdclaw_stale_/);
		expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
			first.fingerprint,
		);
	},
);

it.each([
	{ label: "follower drop", incomingFollowers: 5, incomingBio: "Bio" },
	{ label: "empty bio", incomingFollowers: 100, incomingBio: "" },
])(
	"keeps a conflicting local legacy alias intact on replay after $label",
	async ({ incomingFollowers, incomingBio }) => {
		const { db, repoPath } = await handoff((remote) => {
			profile(remote, 3, "other");
			remote
				.prepare(
					"update profiles set followers_count=?, bio=? where id='profile_user_3'",
				)
				.run(incomingFollowers, incomingBio);
			recordProfileSnapshot(remote, "profile_user_3", "test", newer);
		});
		profile(db, 3, "old_other");
		db.exec(
			"update profiles set followers_count=100, bio='Local bio' where id='profile_user_3'",
		);
		recordProfileSnapshot(db, "profile_user_3", "test", older);
		insertTestProfile(db, {
			id: "legacy_3",
			handle: "alias_3",
			rawJson: JSON.stringify({ id: "3", username: "alias_3" }),
		});
		db.exec(
			"insert into accounts(id,name,handle,external_user_id,transport,is_default,created_at) values('local','Local','me','999','bird',1,'2026-01-01');" +
				"insert into dm_conversations values('dm1','local','legacy_3','DM','accepted','2026-01-01',0,0);" +
				"insert into dm_messages values('m1','dm1','legacy_3','hi','2026-01-01','inbound',0,0);" +
				"insert into follow_edges values('local','following','legacy_3','99','test',1,'2025','2025',null,'2025');",
		);
		const first = await importBackup({ db, repoPath });
		const replay = await importBackup({ db, repoPath });
		expect(
			db
				.prepare("select sender_profile_id from dm_messages where id='m1'")
				.get(),
		).toEqual({ sender_profile_id: "legacy_3" });
		expect(
			db
				.prepare(
					"select profile_id, external_user_id from follow_edges where profile_id='legacy_3'",
				)
				.get(),
		).toEqual({ profile_id: "legacy_3", external_user_id: "99" });
		expect(replay.fingerprint).toEqual(first.fingerprint);
	},
);

it("preserves local follow external_user_id on uncontested numeric profiles through retry and replay", async () => {
	const { db, repoPath } = await handoff((remote) => {
		profile(remote, 3, "other");
		remote.exec(
			"update profiles set followers_count=5 where id='profile_user_3'",
		);
		recordProfileSnapshot(remote, "profile_user_3", "test", newer);
	});
	profile(db, 3, "old_other");
	db.exec("update profiles set followers_count=100 where id='profile_user_3'");
	recordProfileSnapshot(db, "profile_user_3", "test", older);
	db.exec(
		"insert into accounts(id,name,handle,external_user_id,transport,is_default,created_at) values('local','Local','me','999','bird',1,'2026-01-01');" +
			"insert into follow_edges values('local','following','profile_user_3','99','test',1,'2025','2025',null,'2025');",
	);
	const first = await importBackup({ db, repoPath });
	const replay = await importBackup({ db, repoPath });
	expect(
		db
			.prepare(
				"select external_user_id from follow_edges where profile_id='profile_user_3'",
			)
			.get(),
	).toEqual({ external_user_id: "99" });
	expect(replay.fingerprint).toEqual(first.fingerprint);
});

it.each([
	{ local: "\u212aelvin", incoming: " kelvin " },
	{ local: "H\u00c9LD", incoming: "h\u00e9ld" },
])(
	"blocks a proven legacy alias from colliding with Unicode case variant $local vs $incoming",
	async ({ local, incoming }) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestProfile(remote, {
				id: "legacy_user_3",
				handle: incoming,
				displayName: "Legacy 3",
				rawJson: JSON.stringify({ id: "3", username: incoming }),
			});
			recordProfileSnapshot(remote, "legacy_user_3", "test", newer);
		});
		profile(db, 4, local, "2026-12-01T00:00:00.000Z");
		await expectRollback(db, repoPath);
		expect(
			db.prepare("select handle from profiles where id='profile_user_4'").get(),
		).toEqual({ handle: local });
	},
);

it.each([
	{ local: "\u212aelvin", incoming: "kelvin" },
	{ local: " held ", incoming: "held" },
	{ local: "H\u00c9LD", incoming: "h\u00e9ld" },
])(
	"keeps a blocked self alias reserved on replay for $local vs $incoming",
	async ({ local, incoming }) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestAccount(remote, {
				id: "primary",
				handle: "@kelvin",
				externalUserId: "33",
				isDefault: 1,
			});
			insertTestProfile(remote, {
				id: "profile_me",
				handle: incoming,
				rawJson: JSON.stringify({ id: "33" }),
			});
			recordProfileSnapshot(remote, "profile_me", "test", newer);
		});
		insertTestAccount(db, {
			id: "primary",
			handle: "@kelvin",
			externalUserId: "33",
			isDefault: 1,
		});
		profile(db, 4, local, "2026-12-01T00:00:00.000Z");
		const first = await importBackup({ db, repoPath });
		const before = db
			.prepare("select id, handle from profiles order by id")
			.all();
		const replay = await importBackup({ db, repoPath });
		expect(
			db.prepare("select id, handle from profiles order by id").all(),
		).toEqual(before);
		expect(replay.fingerprint).toEqual(first.fingerprint);
	},
);

it.each(["profile_user_3", "legacy_x", "profile_me"])(
	"recovers missing %s on replay without duplicating normalized local handle",
	async (id) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestAccount(remote, {
				id: "primary",
				handle: "@kelvin",
				externalUserId: "33",
				isDefault: 1,
			});
			insertTestProfile(remote, {
				id,
				handle: "kelvin",
				rawJson: id === "profile_user_3" ? JSON.stringify({ id: "3" }) : "{}",
			});
		});
		insertTestAccount(db, {
			id: "primary",
			handle: "@kelvin",
			externalUserId: "33",
			isDefault: 1,
		});
		profile(db, 4, "\u212aelvin", "2026-12-01T00:00:00.000Z");
		await importBackup({ db, repoPath });
		const before = db
			.prepare("select id, handle from profiles order by id")
			.all();
		if (id !== "profile_me")
			db.prepare("delete from profiles where id=?").run(id);
		await importBackup({ db, repoPath });
		expect(
			db.prepare("select id, handle from profiles order by id").all(),
		).toEqual(before);
	},
);

it.each([
	{ alias: "held", replacement: " held " },
	{ alias: "kelvin", replacement: "\u212aelvin" },
	{ alias: "h\u00e9ld", replacement: "H\u00c9LD" },
])(
	"blocks proven alias replay when B gives another user $replacement for $alias",
	async ({ alias, replacement }) => {
		const h = home();
		const repoA = h.makeTempDir();
		profile(h.db, 1, "alternative");
		profile(h.db, 2, "taken", newer);
		insertTestProfile(h.db, {
			id: "friend",
			handle: alias,
			rawJson: JSON.stringify({ id: "3", username: alias }),
		});
		recordProfileSnapshot(h.db, "friend", "test", newer);
		await exportBackup({ db: h.db, repoPath: repoA });

		const repoB = h.makeTempDir();
		const bDb = h.switchHome().db;
		profile(bDb, 4, replacement, "2026-12-01T00:00:00.000Z");
		await exportBackup({ db: bDb, repoPath: repoB });

		const db = h.switchHome().db;
		profile(db, 1, "taken", older);
		insertTestTweet(db, {
			id: "local-only",
			authorProfileId: "profile_user_1",
		});
		syncIdentitySearchIndexForProfileIds(db, ["profile_user_1"]);

		await importBackup({ db, repoPath: repoA });
		await importBackup({ db, repoPath: repoB });
		// Simulate B having displaced profile_user_3 so replay attempts to reclaim alias.
		db.prepare(
			"update profiles set handle='birdclaw_stale_03353c3f6bc8' where id='profile_user_3'",
		).run();
		await expectRollback(db, repoA);
		expect(
			db.prepare("select handle from profiles where id='profile_user_3'").get(),
		).toEqual({ handle: "birdclaw_stale_03353c3f6bc8" });
		expect(
			db.prepare("select handle from profiles where id='profile_user_4'").get(),
		).toEqual({ handle: replacement });
	},
);

it.each([" held ", "\u212aelvin"])(
	"succeeds on replay when canonical profile is preserved alongside %j",
	async (padded) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestProfile(remote, {
				id: "friend",
				handle: padded === " held " ? "held" : "kelvin",
				rawJson: JSON.stringify({
					id: "3",
					username: padded === " held " ? "held" : "kelvin",
				}),
			});
			recordProfileSnapshot(remote, "friend", "test", newer);
		});
		const alias = padded === " held " ? "held" : "kelvin";
		await importBackup({ db, repoPath });
		profile(db, 4, padded, "2026-12-01T00:00:00.000Z");
		db.prepare(
			"update profiles set handle=?, display_name='Newer 3' where id='profile_user_3'",
		).run(alias);
		recordProfileSnapshot(
			db,
			"profile_user_3",
			"test",
			"2026-12-02T00:00:00.000Z",
		);
		const before = getBackupDatabaseFingerprint(db);
		const replay = await importBackup({ db, repoPath });
		expect(replay.fingerprint).toEqual(before);
	},
);

it.each([older, undefined])(
	"retains the displaced alias holder’s observation date (%s) and avoids a padded stale handle",
	async (seen) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestProfile(remote, {
				id: "friend",
				handle: "held",
				rawJson: JSON.stringify({ id: "3", username: "held" }),
			});
			recordProfileSnapshot(remote, "friend", "test", newer);
		});
		profile(db, 4, "held", seen);
		profile(db, 5, " birdclaw_stale_dcbdbd6729ca ", "2026-12-01T00:00:00.000Z");
		const first = await importBackup({ db, repoPath });
		expect(
			db.prepare("select handle from profiles where id='profile_user_4'").get(),
		).toEqual({ handle: "birdclaw_stale_dcbdbd6729ca_1" });
		expect(
			db
				.prepare(
					"select last_seen_at from profile_snapshots where profile_id='profile_user_4' and handle='held'",
				)
				.all(),
		).toEqual([{ last_seen_at: seen ?? new Date(0).toISOString() }]);
		const rows = db.prepare("select handle from profiles").all() as Array<{
			handle: string;
		}>;
		expect(
			new Set(rows.map((r) => r.handle.trim().replace(/^@+/, "").toLowerCase()))
				.size,
		).toBe(rows.length);
		expect((await importBackup({ db, repoPath })).fingerprint).toEqual(
			first.fingerprint,
		);
	},
);

it.each(["stale", "stub"] as const)(
	"avoids normalized collision with padded local %s handle during ordinary merge",
	async (kind) => {
		const h = home();
		const repoPath = h.makeTempDir();
		const base =
			kind === "stale"
				? "birdclaw_stale_dcbdbd6729ca"
				: "birdclaw_stub_03353c3f6bc8";
		profile(h.db, 3, "held", kind === "stale" ? newer : older);
		profile(h.db, 6, base, newer);
		await exportBackup({ db: h.db, repoPath });
		const db = h.switchHome().db;
		profile(db, 4, "held", kind === "stale" ? older : newer);
		profile(db, 5, ` ${base}_1 `, older);
		await importBackup({ db, repoPath });
		const rows = db.prepare("select handle from profiles").all() as Array<{
			handle: string;
		}>;
		expect(
			new Set(rows.map((r) => r.handle.trim().replace(/^@+/, "").toLowerCase()))
				.size,
		).toBe(rows.length);
		const targetId = kind === "stale" ? "profile_user_4" : "profile_user_3";
		expect(
			db.prepare("select handle from profiles where id=?").get(targetId),
		).toEqual({ handle: `${base}_2` });
	},
);

it("keeps identity_search_index aligned when a displaced profile reuses its own incoming stale handle", async () => {
	const h = home();
	const repoPath = h.makeTempDir();
	profile(h.db, 1, "h2", "2026-06-01T00:00:00.000Z");
	profile(h.db, 4, "birdclaw_stale_dcbdbd6729ca", "2026-05-01T00:00:00.000Z");
	await exportBackup({ db: h.db, repoPath });
	const db = h.switchHome().db;
	profile(db, 4, "h2", "2026-04-01T00:00:00.000Z");
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select handle from profiles where id='profile_user_4'").get(),
	).toEqual({ handle: "birdclaw_stale_dcbdbd6729ca" });
	expect(
		db
			.prepare(
				"select value from identity_search_index where profile_id='profile_user_4' and kind='profile_handle'",
			)
			.get(),
	).toEqual({ value: "birdclaw_stale_dcbdbd6729ca" });
});

it("avoids reassigning a merging alias its own stale handle", async () => {
	const h = home();
	const repoPath = h.makeTempDir();
	insertTestProfile(h.db, {
		id: "alias5",
		handle: "birdclaw_stale_03c931ea60ea",
		rawJson: JSON.stringify({
			id: "5",
			username: "birdclaw_stale_03c931ea60ea",
		}),
	});
	recordProfileSnapshot(h.db, "alias5", "test", "2026-03-01T00:00:00.000Z");
	await exportBackup({ db: h.db, repoPath });
	const db = h.switchHome().db;
	profile(db, 5, "birdclaw_stub_0193200c33de");
	await importBackup({ db, repoPath });
	expect(
		db.prepare("select handle from profiles where id='profile_user_5'").get(),
	).toEqual({ handle: "birdclaw_stale_03c931ea60ea" });
});

it.each([" birdclaw_stub_03353c3f6bc8 ", "@birdclaw_stub_03353c3f6bc8"])(
	"avoids normalized collision with local reserved handle %j on replay",
	async (occupied) => {
		const { db, repoPath } = await handoff((remote) => {
			insertTestAccount(remote, {
				id: "primary",
				handle: "@kelvin",
				externalUserId: "33",
				isDefault: 1,
			});
			insertTestProfile(remote, {
				id: "profile_user_3",
				handle: "kelvin",
				rawJson: JSON.stringify({ id: "3" }),
			});
		});
		insertTestAccount(db, {
			id: "primary",
			handle: "@kelvin",
			externalUserId: "33",
			isDefault: 1,
		});
		profile(db, 4, "\u212aelvin", "2026-12-01T00:00:00.000Z");
		await importBackup({ db, repoPath });
		db.prepare("delete from profiles where id='profile_user_3'").run();
		profile(db, 5, occupied, "2026-12-01T00:00:00.000Z");
		await importBackup({ db, repoPath });
		const rows = db.prepare("select handle from profiles").all() as Array<{
			handle: string;
		}>;
		expect(
			new Set(rows.map((r) => r.handle.trim().replace(/^@+/, "").toLowerCase()))
				.size,
		).toBe(rows.length);
	},
);
