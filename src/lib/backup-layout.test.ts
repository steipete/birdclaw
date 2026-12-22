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
	getBackupDatabaseFingerprint,
	validateBackup,
} from "./backup";
import {
	BACKUP_TABLE_CODECS,
	countBackupFiles,
	type BackupJsonRecord,
} from "./backup-table-codecs";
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
	insertTestTweet(db, { createdAt: "1970-01-01T00:00:00.000Z", likeCount: 17 });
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
	// Reproduce the legacy fixture with one row per populated codec.
	const legacyFiles = BACKUP_TABLE_CODECS.flatMap((codec) => {
		const rows = db.prepare(codec.exportSql).all() as BackupJsonRecord[];
		if (!rows.length) return [];
		expect(rows).toHaveLength(1);
		const relative = codec.shardPath(rows[0]!);
		const text = JSON.stringify(rows[0]) + "\n";
		mkdirSync(path.dirname(path.join(legacy, relative)), { recursive: true });
		writeFileSync(path.join(legacy, relative), text);
		return [
			{
				path: relative,
				rows: 1,
				sha256: hash(text),
				bytes: Buffer.byteLength(text),
			},
		];
	});
	const manifest = {
		app: "birdclaw",
		schemaVersion: 8,
		generatedAt: "2026-01-01T00:00:00Z",
		counts: countBackupFiles(legacyFiles),
		files: legacyFiles,
		backupHash: hash(
			legacyFiles
				.map((f) => `${f.path}\t${f.rows}\t${f.bytes}\t${f.sha256}`)
				.sort()
				.join("\n"),
		),
	};
	writeFileSync(path.join(legacy, "manifest.json"), JSON.stringify(manifest));
	const replica = h.makeTempDir();
	const first = await exportBackup({ repoPath: replica, db });
	expect(first.manifest.schemaVersion).toBe(9);
	const paths = first.manifest.files.map((file) => file.path);
	expect(paths).toEqual([...paths].sort());
	expect(first.manifest.files.map((file) => file.path)).toEqual(
		expect.arrayContaining([
			"data/v9/tweets/unknown-ea.jsonl",
			"data/v9/timeline_edges/home/unknown-ea.jsonl",
			"data/v9/collections/likes/unknown-ea.jsonl",
			"data/v9/tweet_revisions/unknown-ea.jsonl",
			"data/v9/profile_snapshots/ce.jsonl",
			"data/v9/tweets/2026-01-01.observations.jsonl",
		]),
	);
	const manifestPath = path.join(replica, "manifest.json");
	const bytes = readFileSync(manifestPath);
	writeFileSync(
		manifestPath,
		JSON.stringify({ ...first.manifest, schemaVersion: 8 }),
	);
	expect((await validateBackup(replica)).errors.join(" ")).toContain(
		"does not match schema",
	);
	writeFileSync(manifestPath, bytes);
	for (const repoPath of [legacy, replica]) {
		h.switchHome();
		const imported = await importBackup({
			repoPath,
			db: h.db,
			mode: "replace",
		});
		expect(imported.fingerprint).toEqual(expected);
		const exported = await exportBackup({ repoPath, db: h.db });
		const repeated = await exportBackup({ repoPath, db: h.db });
		expect(repeated.manifest).toEqual(exported.manifest);
		expect(exported.manifest.files).toEqual(first.manifest.files);
		expect((await validateBackup(repoPath)).ok).toBe(true);
	}
	expect(readFileSync(manifestPath)).toEqual(bytes);
	h.switchHome();
	expect(
		(await importBackup({ repoPath: legacy, db: h.db, mode: "replace" }))
			.fingerprint,
	).toEqual(expected);

	// A correct file hash and row count cannot establish that both halves exist.
	const broken = JSON.parse(
		readFileSync(manifestPath, "utf8"),
	) as typeof first.manifest;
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

it("assigns UTC days consistently and preserves a custom backup README", async () => {
	const h = home();
	insertTestAccount(h.db);
	insertTestProfile(h.db);
	insertTestTweet(h.db, { id: "unzoned", createdAt: "2026-01-01T23:30:00" });
	insertTestTweet(h.db, {
		id: "offset",
		createdAt: "2026-01-01T23:30:00-05:00",
	});
	insertTestTweet(h.db, { id: "date-only", createdAt: "2026-01-03" });
	insertTestTweet(h.db, { id: "sqlite", createdAt: "2026-01-04 23:30:00" });
	const repoPath = h.makeTempDir();
	const readme = path.join(repoPath, "README.md");
	writeFileSync(readme, "My backup\n");
	await exportBackup({ repoPath, db: h.db });
	expect(readFileSync(readme, "utf8")).toBe("My backup\n");
	for (const [day, id] of [
		["01", "unzoned"],
		["02", "offset"],
		["03", "date-only"],
		["04", "sqlite"],
	]) {
		const content = readFileSync(
			path.join(repoPath, `data/v9/tweets/2026-01-${day}.jsonl`),
			"utf8",
		);
		expect(JSON.parse(content).id).toBe(id);
	}
});

it("keeps content bytes fixed when only observations change and when a new day arrives", async () => {
	const h = home();
	insertTestAccount(h.db);
	insertTestProfile(h.db);
	insertTestTweet(h.db, { id: "old", createdAt: "2026-01-01T12:00:00Z" });
	recordProfileSnapshot(h.db, "profile:test", "bird", "2026-01-01T12:00:00Z");
	const repo = h.makeTempDir();
	const first = await exportBackup({ repoPath: repo, db: h.db });
	const bodies = new Map(
		first.manifest.files
			.filter((f) => !f.path.includes(".observations."))
			.map((f) => [f.path, readFileSync(path.join(repo, f.path))]),
	);
	h.db.prepare("update tweets set like_count = 20 where id = 'old'").run();
	recordProfileSnapshot(h.db, "profile:test", "bird", "2026-01-02T12:00:00Z");
	insertTestTweet(h.db, { id: "new", createdAt: "2026-01-02T12:00:00Z" });
	await exportBackup({ repoPath: repo, db: h.db });
	for (const [p, bytes] of bodies)
		expect(readFileSync(path.join(repo, p))).toEqual(bytes);
	h.switchHome();
	await importBackup({ repoPath: repo, db: h.db });
	expect(
		h.db.prepare("select like_count from tweets where id = 'old'").get(),
	).toEqual({ like_count: 20 });
	expect(
		h.db.prepare("select last_seen_at from profile_snapshots").get(),
	).toEqual({ last_seen_at: "2026-01-02T12:00:00Z" });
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

it("sorts schema 9 content and observations by the same logical key across cursor order", async () => {
	const h = home();
	insertTestAccount(h.db);
	insertTestProfile(h.db);
	const ids = ["\uE000", "🪶", "a", 'a"b'];
	for (const [index, id] of ids.entries()) {
		insertTestTweet(h.db, { id, createdAt: `2026-01-01T00:00:0${index}Z` });
	}
	const repoPath = h.makeTempDir();
	await exportBackup({ repoPath, db: h.db });
	const expected = ids.map((id) => JSON.stringify([id])).sort();
	for (const suffix of ["", ".observations"]) {
		const content = readFileSync(
			path.join(repoPath, `data/v9/tweets/2026-01-01${suffix}.jsonl`),
			"utf8",
		);
		const keys = content
			.trimEnd()
			.split("\n")
			.map((line) => JSON.stringify([JSON.parse(line).id]));
		expect(keys).toEqual(expected);
	}
});
