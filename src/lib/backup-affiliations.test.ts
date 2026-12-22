// @vitest-environment node
import { expect, it } from "vitest";
import { insertTestProfile, useTestHome } from "../test/test-home";
import { exportBackup, importBackup } from "./backup";
import {
	recordProfileSnapshot,
	rekeyProfileSnapshots,
} from "./profile-history";
const home = useTestHome();
const august = "2026-08-01T00:00:00.000Z";
const december = "2026-12-21T00:00:00.000Z";
it.each(["original", "canonical", undefined])(
	"keeps both labels when a handoff folds an organization alias (prior snapshot: %s)",
	async (prior) => {
		const h = home();
		const repoPath = h.makeTempDir();
		insertTestProfile(h.db, {
			id: "profile_user_2",
			handle: "oldorg",
			rawJson: '{"id":"2"}',
		});
		recordProfileSnapshot(h.db, "profile_user_2", "test", december);
		insertTestProfile(h.db, {
			id: "profile_user_1",
			handle: "neworg",
			rawJson: '{"id":"1"}',
		});
		recordProfileSnapshot(h.db, "profile_user_1", "test", december);
		await exportBackup({ repoPath, db: h.db });
		const db = h.switchHome().db;
		insertTestProfile(db, {
			id: "profile_user_1",
			handle: "neworg",
			rawJson: '{"id":"1"}',
		});
		insertTestProfile(db, {
			id: "org_alias",
			handle: "oldorg",
			rawJson: '{"id":"1"}',
		});
		recordProfileSnapshot(db, "org_alias", "test", august);
		insertTestProfile(db, {
			id: "profile_user_3",
			handle: "member",
			rawJson: '{"id":"3"}',
		});
		db.exec(`insert into profile_affiliations(subject_profile_id,organization_profile_id,label,source,is_active,first_seen_at,last_seen_at,raw_json,updated_at) values
  ('profile_user_3','org_alias','Prior label','test',1,'2026-08-01','2026-08-01','{}','2026-08-01'),
  ('profile_user_3','profile_user_1','New label','test',1,'2026-12-01','2026-12-01','{}','2026-12-01')`);
		if (prior) recordProfileSnapshot(db, "profile_user_3", "test", december);
		if (prior === "canonical")
			rekeyProfileSnapshots(db, "org_alias", "profile_user_1");
		const first = await importBackup({ repoPath, db });
		const when = prior ? december : new Date(0).toISOString();
		expect(
			db
				.prepare(
					"select source,observed_at,last_seen_at from profile_snapshots where profile_id='profile_user_3'",
				)
				.all(),
		).toEqual([
			{
				source: prior ? "test" : "affiliation_merge",
				observed_at: when,
				last_seen_at: when,
			},
		]);
		expect(
			db
				.prepare(
					"select organization_profile_id,label from profile_affiliations where subject_profile_id='profile_user_3'",
				)
				.all(),
		).toEqual([
			{ organization_profile_id: "profile_user_1", label: "New label" },
		]);
		expect(
			db
				.prepare(`select label from profile_affiliations where subject_profile_id='profile_user_3'
  union select json_extract(j.value,'$.label') as label from profile_snapshots s,json_each(s.affiliations_json) j where s.profile_id='profile_user_3' order by label`)
				.all(),
		).toEqual([{ label: "New label" }, { label: "Prior label" }]);
		expect((await importBackup({ repoPath, db })).fingerprint).toEqual(
			first.fingerprint,
		);
		const backup = h.makeTempDir();
		await exportBackup({ repoPath: backup, db });
		const restored = await importBackup({
			repoPath: backup,
			db: h.switchHome().db,
			mode: "replace",
		});
		expect(restored.fingerprint).toEqual(first.fingerprint);
	},
);
