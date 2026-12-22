// @vitest-environment node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { insertTestProfile, useTestHome } from "../test/test-home";
import {
	__test__,
	exportBackup,
	getBackupDatabaseFingerprint,
	importBackup,
	syncBackup,
	maybeAutoSyncBackup,
	validateBackup,
} from "./backup";

const testHome = useTestHome({
	prefix: "birdclaw-backup-validation-",
	seedDemoData: false,
});
afterEach(() => __test__.setBeforeDatabaseOpen(undefined));

describe("backup input validation", () => {
	it("offers restore advice only for a rolled-back handle collision during merge", async () => {
		const { db, makeTempDir } = testHome();
		const repoPath = makeTempDir();
		insertTestProfile(db, { id: "profile_user_1", handle: "first" });
		insertTestProfile(db, { id: "profile_user_2", handle: "second" });
		await exportBackup({ repoPath, db });
		db.exec("delete from profiles");
		const before = getBackupDatabaseFingerprint(db);
		db.exec(`create temp trigger collide after insert on profiles begin
			update profiles set handle = new.handle;
		end`);
		await expect(importBackup({ repoPath, db })).rejects.toThrow(
			/Nothing was changed.*only a copy.*copy the database first.*birdclaw backup import <repo> --restore.*local-only rows/,
		);
		expect(getBackupDatabaseFingerprint(db)).toEqual(before);
		await expect(
			importBackup({ repoPath, db, mode: "replace" }),
		).rejects.toThrow(/^UNIQUE constraint failed: profiles\.handle$/);
		db.exec(`drop trigger collide;
			create temp trigger different after insert on profiles begin
				select raise(abort, 'UNIQUE constraint failed: profiles.handle, profiles.id');
			end`);
		await expect(importBackup({ repoPath, db })).rejects.toThrow(
			/^UNIQUE constraint failed: profiles\.handle, profiles\.id$/,
		);
	});

	it.each(
		[undefined, "8", 1.5, {}, [8], true, null, 0, 10].map((version) => ({
			version,
		})),
	)(
		"rejects malformed or unsupported schema version $version before import",
		async ({ version }) => {
			const { db, makeTempDir } = testHome();
			const repoPath = makeTempDir("birdclaw-schema-");
			await exportBackup({ repoPath, db });
			const manifestPath = path.join(repoPath, "manifest.json");
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			manifest.schemaVersion = version;
			writeFileSync(manifestPath, JSON.stringify(manifest));
			const before = getBackupDatabaseFingerprint(db);
			const validation = await validateBackup(repoPath);
			expect(validation.ok).toBe(false);
			expect(validation.errors.join(" ")).toContain(
				"Unsupported backup schema version",
			);
			await expect(
				importBackup({ repoPath, db, mode: "replace" }),
			).rejects.toThrow("Unsupported backup schema version");
			expect(getBackupDatabaseFingerprint(db)).toEqual(before);
		},
	);
	it("refuses newer backups before recovery, database access or Git initialization", async () => {
		const h = testHome();
		const repoPath = h.makeTempDir();
		const manifestPath = path.join(repoPath, "manifest.json");
		const content = JSON.stringify({ app: "birdclaw", schemaVersion: 10 });
		writeFileSync(
			h.paths.configPath,
			JSON.stringify({ backup: { repoPath, autoSync: true } }),
		);
		writeFileSync(manifestPath, content);
		const opened = vi.fn();
		__test__.setBeforeDatabaseOpen(opened);
		const error = /Unsupported backup schema version 10.*upgrade birdclaw/;
		expect((await validateBackup(repoPath)).errors[0]).toMatch(error);
		await expect(
			importBackup({ repoPath, mode: "replace", validate: false }),
		).rejects.toThrow(error);
		await expect(exportBackup({ repoPath, commit: true })).rejects.toThrow(
			error,
		);
		await expect(syncBackup({ repoPath })).rejects.toThrow(error);
		expect(opened).not.toHaveBeenCalled();
		expect(existsSync(h.paths.dbPath)).toBe(false);
		expect(existsSync(path.join(repoPath, ".git"))).toBe(false);
		expect(readFileSync(manifestPath, "utf8")).toBe(content);

		process.env.BIRDCLAW_BACKUP_AUTO_SYNC = "1";
		const db = h.db;
		await expect(maybeAutoSyncBackup(db)).resolves.toMatchObject({
			ok: false,
			error: expect.stringMatching(error),
		});
		expect(
			db
				.prepare("select * from sync_cache where cache_key='backup:auto-sync'")
				.all(),
		).toEqual([]);
	});
	it.each([1, 8, 9])(
		"accepts supported integer schema version %i for an empty archive",
		async (version) => {
			const { db, makeTempDir } = testHome();
			const repoPath = makeTempDir("birdclaw-schema-valid-");
			await exportBackup({ repoPath, db });
			const manifestPath = path.join(repoPath, "manifest.json");
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			manifest.schemaVersion = version;
			writeFileSync(manifestPath, JSON.stringify(manifest));
			expect((await validateBackup(repoPath)).ok).toBe(true);
			await expect(importBackup({ repoPath, db })).resolves.toMatchObject({
				ok: true,
			});
		},
	);
	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
		"rejects shard limit %s before opening the database or creating the export directory",
		async (maxShardBytes) => {
			const home = testHome();
			const repoPath = path.join(
				home.makeTempDir("birdclaw-invalid-export-"),
				"new-backup",
			);
			const opened = vi.fn();
			__test__.setBeforeDatabaseOpen(opened);
			await expect(exportBackup({ repoPath, maxShardBytes })).rejects.toThrow(
				"Backup shard byte limit must be a positive integer",
			);
			expect(opened).not.toHaveBeenCalled();
			expect(existsSync(repoPath)).toBe(false);
		},
	);
});
