// @vitest-environment node
import {
	existsSync,
	mkdirSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { useTestHome } from "../test/test-home";
import {
	__test__,
	exportBackup,
	getBackupDatabaseFingerprint,
	importBackup,
} from "./backup";
import { getImportRepository } from "./import-repository";
import NativeSqliteDatabase, { type Database } from "./sqlite";

const home = useTestHome();

it("flushes rows before exhausting a cursor and keeps later tables in the same WAL snapshot", async () => {
	const h = home();
	const db = h.db;
	const repoPath = h.makeTempDir();
	const roots = await __test__.transactionRootPaths(repoPath);
	db.exec(`with recursive seq(n) as (values(1) union all select n+1 from seq where n<2400)
		insert into tweet_sources select printf('%05d',n),'test',printf('%01500d',n),'2026-01-01' from seq`);
	const expected = getBackupDatabaseFingerprint(db);
	const writer = new NativeSqliteDatabase(h.paths.dbPath, { timeout: 100 });
	let visits = 0;
	let flushed = false;
	const instrumented = new Proxy(db, {
		get(target, property) {
			if (property === "prepare")
				return (sql: string) => {
					const query = target.prepare(sql);
					if (!sql.includes(" from tweet_sources order by ")) return query;
					return {
						all() {
							throw new Error("export must not materialize the table");
						},
						*iterate() {
							for (const row of query.iterate()) {
								if (++visits === 500) {
									const root = roots.find((dir) => existsSync(dir))!;
									const stage = path.join(
										root,
										readdirSync(root).find((name) =>
											name.startsWith("stage-"),
										)!,
										"data",
									);
									flushed = readdirSync(stage).some(
										(name) =>
											name.startsWith("shard-") &&
											statSync(path.join(stage, name)).size > 0,
									);
									writer.exec(
										"insert into tweet_actions values ('later','account',null,'test','late','2026-01-01')",
									);
								}
								yield row;
							}
						},
					};
				};
			const value = Reflect.get(target, property) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Database;
	try {
		const { manifest } = await exportBackup({ db: instrumented, repoPath });
		expect(visits).toBe(2400);
		expect(flushed).toBe(true);
		expect(manifest.counts.tweet_actions).toBeUndefined();
		expect(db.prepare("select id from tweet_actions").get()).toEqual({
			id: "later",
		});
	} finally {
		writer.close();
	}
	const insert = vi.spyOn(getImportRepository(db), "insertRows");
	try {
		const restored = await importBackup({ repoPath, db, mode: "replace" });
		expect(restored.fingerprint).toEqual(expected);
		expect(
			Math.max(...insert.mock.calls.map(([, rows]) => rows.length)),
		).toBeLessThan(2400);
	} finally {
		insert.mockRestore();
	}
}, 15000);

it("recovers partial shards left before a publication journal exists", async () => {
	const h = home();
	const repoPath = h.makeTempDir();
	const [root] = await __test__.transactionRootPaths(repoPath);
	const stage = path.join(root, "stage-interrupted");
	mkdirSync(path.join(stage, "data"), { recursive: true, mode: 0o700 });
	writeFileSync(path.join(stage, "data", "shard-0"), "partial", {
		mode: 0o600,
	});
	await exportBackup({ repoPath, db: h.db });
	expect(existsSync(stage)).toBe(false);
});
