// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
	insertTestAccount,
	insertTestProfile,
	insertTestTweet,
	insertTestDmConversation,
	insertTestDmMessage,
	useTestHome,
} from "../test/test-home";
import {
	exportBackup,
	importBackup,
	syncBackup,
	getBackupDatabaseFingerprint,
	validateBackup,
} from "./backup";
import { type BackupJsonRecord } from "./backup-table-codecs";
import {
	createBackupLayoutValidator,
	parseBackupLayoutPath,
} from "./backup-layout";
import NativeSqliteDatabase from "./sqlite";
import { recordProfileSnapshot } from "./profile-history";

const home = useTestHome();
const hash = (content: string) =>
	createHash("sha256").update(content).digest("hex");

it("restores the same portable database from schema 8 and split schema 9 fixtures", async () => {
	const h = home();
	const db = h.db;
	insertTestAccount(db);
	insertTestProfile(db);
	insertTestTweet(db, {
		authorProfileId: "profile_me",
		createdAt: "1970-01-01T00:00:00.000Z",
		likeCount: 17,
	});
	insertTestDmConversation(db);
	insertTestDmMessage(db);
	recordProfileSnapshot(db, "profile:test", "bird", "2026-01-01T00:00:00Z");
	db.exec(`
		insert into tweet_collections (account_id, tweet_id, kind, source, raw_json, updated_at)
		values ('account:test','tweet:test','likes','archive','{}','2026-01-01T00:00:00Z');
		insert into tweet_account_edges (account_id, tweet_id, kind, first_seen_at, last_seen_at, seen_count, source, raw_json, updated_at)
		values ('account:test','tweet:test','home','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',3,'archive','{}','2026-01-01T00:00:00Z');
		insert into tweet_revisions (root_tweet_id, revision_id, revision_index, source, observed_at)
		values ('tweet:test','tweet:test',0,'archive','2026-01-01T00:00:00Z');
	`);
	const expected = getBackupDatabaseFingerprint(db);
	const legacy = h.makeTempDir();
	const { manifest } = await exportBackup({ repoPath: legacy, db });
	expect(manifest.schemaVersion).toBe(8);
	const row = (file: string) =>
		JSON.parse(
			readFileSync(path.join(legacy, "data", file + ".jsonl"), "utf8"),
		) as BackupJsonRecord;
	const { like_count, ...tweet } = row("tweets/unknown");
	const { observed_at, ...revision } = row("tweet_revisions");
	const { updated_at, ...like } = row("collections/likes");
	const {
		last_seen_at,
		updated_at: updated,
		seen_count,
		...edge
	} = row("timeline_edges/home");
	const { last_seen_at: lastSeen, ...snapshot } = row("profile_snapshots");
	const replica = h.makeTempDir();
	const fixture = {
		accounts: row("accounts"),
		"dms/conversations": row("dms/conversations"),
		"v9/dms/2026-01-01": row("dms/2026"),
		"v9/profiles/ce": row("profiles"),
		"v9/profile_snapshots/ce": snapshot,
		"v9/profile_snapshots/2026-01-01.observations": {
			profile_id: snapshot.profile_id,
			snapshot_hash: snapshot.snapshot_hash,
			last_seen_at: lastSeen,
		},
		"v9/tweets/unknown-ea.part-0001": tweet,
		"v9/tweets/2026-01-01.observations.part-0001": { id: tweet.id, like_count },
		"v9/tweet_revisions/unknown-ea": revision,
		"v9/tweet_revisions/2026-01-01.observations": {
			revision_id: revision.revision_id,
			observed_at,
		},
		"v9/collections/likes/unknown-ea": like,
		"v9/collections/likes/2026-01-01.observations": {
			account_id: like.account_id,
			tweet_id: like.tweet_id,
			kind: like.kind,
			updated_at,
		},
		"v9/timeline_edges/home/unknown-ea": edge,
		"v9/timeline_edges/home/2026-01-01.observations": {
			account_id: edge.account_id,
			tweet_id: edge.tweet_id,
			kind: edge.kind,
			last_seen_at,
			updated_at: updated,
			seen_count,
		},
	};
	const files = Object.entries(fixture).map(([name, record]) => {
		const relative = "data/" + name + ".jsonl";
		const text = JSON.stringify(record) + "\n";
		mkdirSync(path.dirname(path.join(replica, relative)), { recursive: true });
		writeFileSync(path.join(replica, relative), text);
		return {
			path: relative,
			rows: 1,
			sha256: hash(text),
			bytes: Buffer.byteLength(text),
		};
	});
	const backupHash = hash(
		files
			.map((f) => `${f.path}\t${f.rows}\t${f.bytes}\t${f.sha256}`)
			.sort()
			.join("\n"),
	);
	const manifestPath = path.join(replica, "manifest.json");
	writeFileSync(
		manifestPath,
		JSON.stringify({ ...manifest, files, backupHash }),
	);
	expect((await validateBackup(replica)).errors.join(" ")).toContain(
		"does not match schema",
	);
	writeFileSync(
		manifestPath,
		JSON.stringify({ ...manifest, schemaVersion: 9, files, backupHash }),
	);

	for (const repoPath of [legacy, replica]) {
		h.switchHome();
		const imported = await importBackup({
			repoPath,
			db: h.db,
			mode: "replace",
		});
		expect(imported.fingerprint).toEqual(expected);
	}

	// Both halves identify the original key. The observation must not put
	// a translated row back on the destination's account.
	h.switchHome();
	insertTestAccount(h.db, { externalUserId: "2000", handle: "@other" });
	await importBackup({ repoPath: replica, db: h.db });
	for (const table of ["tweet_collections", "tweet_account_edges"])
		expect(h.db.prepare(`select account_id from ${table}`).get()).toEqual({
			account_id: "account_x_1000",
		});
	expect(
		h.db.prepare("select seen_count from tweet_account_edges").get(),
	).toEqual({ seen_count: 3 });
	h.switchHome();
	await importBackup({ repoPath: replica, db: h.db, mode: "replace" });

	const before = readFileSync(manifestPath);
	await expect(exportBackup({ repoPath: replica })).rejects.toThrow(
		"Cannot overwrite schema 9",
	);
	await expect(syncBackup({ repoPath: replica })).rejects.toThrow(
		"Cannot overwrite schema 9",
	);
	expect(readFileSync(manifestPath)).toEqual(before);
	const separate = await exportBackup({ repoPath: h.makeTempDir() });
	expect(separate.manifest.schemaVersion).toBe(8);
	expect(separate.manifest.files).toEqual(manifest.files);

	// A correct file hash and row count cannot establish that both halves exist.
	const broken = JSON.parse(
		readFileSync(manifestPath, "utf8"),
	) as typeof manifest;
	const missing = broken.files.find(
		(file) =>
			file.path.startsWith("data/v9/tweets/") &&
			file.path.includes(".observations."),
	)!;
	rmSync(path.join(replica, missing.path));
	broken.files = broken.files.filter((file) => file !== missing);
	broken.backupHash = hash(
		broken.files
			.map((f) => `${f.path}\t${f.rows}\t${f.bytes}\t${f.sha256}`)
			.sort()
			.join("\n"),
	);
	writeFileSync(manifestPath, JSON.stringify(broken));
	expect((await validateBackup(replica)).errors).toEqual([
		"Missing backup observations: tweets",
	]);
	await expect(
		importBackup({ repoPath: replica, mode: "replace" }),
	).rejects.toThrow("Missing backup observations");
	expect(getBackupDatabaseFingerprint(h.db)).toEqual(expected);
}, 30000);

it("rejects missing, duplicate and orphan observation records rather than losing data", () => {
	function check(bodies: BackupJsonRecord[], observations: BackupJsonRecord[]) {
		const scratch = new NativeSqliteDatabase("");
		try {
			const joins = createBackupLayoutValidator(scratch);
			for (const record of observations)
				joins.add(
					parseBackupLayoutPath("data/v9/tweets/unknown.observations.jsonl")!,
					record,
				);
			for (const record of bodies)
				joins.add(
					parseBackupLayoutPath("data/v9/tweets/unknown-ff.jsonl")!,
					record,
				);
			joins.finish();
		} finally {
			scratch.close();
		}
	}
	const body = { id: "t", text: "retained" },
		observation = { id: "t", like_count: 4 };
	expect(() => check([body], [])).toThrow("Missing");
	expect(() => check([], [observation])).toThrow("Orphan");
	expect(() => check([body], [observation, observation])).toThrow("Duplicate");
	expect(() => check([body, body], [observation])).toThrow("Duplicate");
});
