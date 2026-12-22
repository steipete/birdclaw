// @vitest-environment node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { insertTestTweet, useTestHome } from "../test/test-home";
import {
	exportBackup,
	getBackupDatabaseFingerprint,
	importBackup,
	syncBackup,
} from "./backup";
import { appliedBackup } from "./backup-sync-state";
import NativeSqliteDatabase, { type Database } from "./sqlite";

const home = useTestHome();
function setup() {
	const h = home();
	const repoPath = h.makeTempDir();
	const remote = path.join(h.makeTempDir(), "remote.git");
	execFileSync("git", ["init", "--bare", "--initial-branch=main", remote]);
	insertTestTweet(h.db, { id: "shared" });
	h.db.exec(
		"insert into tweet_revisions values('shared','shared',0,'{}','test','2026-01-01')",
	);
	return { repoPath, remote, db: h.db };
}
function copy(db: Database) {
	const file = path.join(home().makeTempDir(), "other.sqlite");
	db.prepare("vacuum into ?").run(file);
	return new NativeSqliteDatabase(file);
}

it("skips only an applied generation, still publishes local changes and validates the exported bytes", async () => {
	const options = setup();
	const { db, repoPath } = options;
	const published = await syncBackup(options);
	expect(published.exportResult.manifest.schemaVersion).toBe(9);
	expect(appliedBackup(db)?.schemaVersion).toBe(9);
	const before = readFileSync(path.join(repoPath, "manifest.json"));
	const repeat = await syncBackup(options);
	expect(repeat.imported).toBe(false);
	expect(repeat.exportResult.git?.committed).toBe(false);
	expect(repeat.exportResult.manifest).toEqual(published.exportResult.manifest);
	expect(readFileSync(path.join(repoPath, "manifest.json"))).toEqual(before);
	insertTestTweet(db, { id: "local" });
	const changed = await syncBackup(options);
	expect(changed.imported).toBe(false);
	expect(changed.exportResult.git?.committed).toBe(true);
	expect(changed.exportResult.manifest.counts.tweets).toBe(2);
	const db2 = home().switchHome().db;
	expect((await syncBackup({ ...options, db: db2 })).imported).toBe(true);
	await importBackup({ repoPath, db: db2, mode: "replace" });
	expect((await syncBackup({ ...options, db: db2 })).imported).toBe(false);
}, 30000);

it("retries a full merge after a successful push with an interrupted state write", async () => {
	const options = setup();
	const { db, remote } = options;
	await syncBackup(options);
	insertTestTweet(db, { id: "published" });
	db.exec(`create trigger interrupt after update on sync_cache when new.cache_key='backup:applied:v1' and json_type(new.value_json)='object'
		begin select raise(abort,'state interrupted'); end`);
	await expect(syncBackup(options)).rejects.toThrow("state interrupted");
	expect(appliedBackup(db)).toBeUndefined();
	expect(
		JSON.parse(
			execFileSync("git", ["--git-dir", remote, "show", "main:manifest.json"], {
				encoding: "utf8",
			}),
		).counts.tweets,
	).toBe(2);
	db.exec("drop trigger interrupt");
	expect((await syncBackup(options)).imported).toBe(true);
}, 30000);

it.each([false, true])(
	"matches a full merge across two publishers (revision edge: %s)",
	async (connected) => {
		const options = setup();
		const { db, repoPath, remote } = options;
		await syncBackup(options);
		const other = copy(db);
		const remotePath = home().makeTempDir();
		insertTestTweet(db, { id: "local" });
		insertTestTweet(other, { id: "remote" });
		other.exec("update tweets set like_count=42 where id='shared'");
		if (connected)
			other.exec(
				"insert into tweet_revision_edges values('shared','remote','test','2026-02-01')",
			);
		const full = copy(db);
		try {
			await syncBackup({ repoPath: remotePath, remote, db: other });
			const expected = await importBackup({ db: full, repoPath: remotePath });
			const reference = await exportBackup({
				db: full,
				repoPath: home().makeTempDir(),
			});
			db.exec(`create temp table writes(kind text);
			create temp trigger revision_insert before insert on tweet_revisions begin insert into writes values('revision'); end;`);
			const actual = await syncBackup({ db, repoPath, remote });
			expect(actual.imported).toBe(true);
			expect(actual.importResult?.fingerprint).toEqual(expected.fingerprint);
			expect(getBackupDatabaseFingerprint(db)).toEqual(expected.fingerprint);
			expect(actual.exportResult.manifest.files).toEqual(
				reference.manifest.files,
			);
			expect(actual.exportResult.manifest.counts.tweets).toBe(3);
			// Schema 9 still joins every body and observation on a changed generation.
			expect(
				db.prepare("select count(*) n from writes where kind='revision'").get(),
			).toEqual({ n: 1 });
			expect(
				db.prepare("select like_count from tweets where id='shared'").get(),
			).toEqual({ like_count: 42 });
		} finally {
			other.close();
			full.close();
		}
	},
	30000,
);

it("does not update identical rows on a full merge", async () => {
	const { db, repoPath } = setup();
	await exportBackup({ repoPath, db });
	db.exec(`create trigger reject_update before update on tweets begin select raise(abort,'unchanged tweet'); end;
	create trigger reject_revision before update on tweet_revisions begin select raise(abort,'unchanged revision'); end;`);
	const before = getBackupDatabaseFingerprint(db);
	expect((await importBackup({ repoPath, db })).fingerprint).toEqual(before);
});

it("merges again if a restore clears applied state before the export snapshot", async () => {
	const options = setup();
	const { db } = options;
	await syncBackup(options);
	db.exec(`create temp table restored(done integer);
		create temp trigger simulate_restore after update on sync_cache
		when new.cache_key='backup:applied:v1' and json_type(new.value_json)='text'
		and not exists(select 1 from restored)
		begin
			insert into restored values(1);
			delete from tweets;
			delete from sync_cache;
		end;`);
	const result = await syncBackup(options);
	expect(result.imported).toBe(true);
	expect(result.exportResult.manifest.counts.tweets).toBe(1);
	expect(db.prepare("select id from tweets").all()).toEqual([{ id: "shared" }]);
}, 30000);

it("can still publish an explicit export from a read-only source", async () => {
	const options = setup();
	await syncBackup(options);
	insertTestTweet(options.db, { id: "second" });
	const db = new NativeSqliteDatabase(home().paths.dbPath, { readonly: true });
	try {
		const result = await exportBackup({
			repoPath: options.repoPath,
			db,
			push: true,
		});
		expect(result.git?.pushed).toBe(true);
		expect(result.manifest.counts.tweets).toBe(2);
	} finally {
		db.close();
	}
}, 30000);
