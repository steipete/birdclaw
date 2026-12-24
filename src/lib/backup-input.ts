import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { Effect } from "effect";
import NativeSqliteDatabase, { type Database } from "./sqlite";
import { BackupSource } from "./backup-identity";
import type { BackupManifest } from "./backup";
import {
	assertReadableBackupFileEffect,
	resolveBackupFilePath,
} from "./backup-filesystem";
import {
	createBackupLayoutValidator,
	parseBackupLayoutPath,
} from "./backup-layout";
import {
	backupShardForPath,
	logicalBackupShardPath,
	type BackupJsonRecord,
} from "./backup-table-codecs";
import { toError, tryPromise, trySync } from "./effect-runtime";

export function withBackupScratch<A, E>(
	use: (scratch: Database) => Effect.Effect<A, E>,
) {
	// SQLite's empty filename opens a private, automatically deleted file.
	return Effect.acquireUseRelease(
		trySync(() => new NativeSqliteDatabase("")),
		(scratch) =>
			trySync(() => scratch.exec("pragma cache_size=-8192; begin")).pipe(
				Effect.flatMap(() => use(scratch)),
			),
		(scratch) => Effect.sync(() => scratch.close()),
	);
}

async function scanLines(
	filePath: string,
	accept: (line: string) => void,
	hash?: ReturnType<typeof createHash>,
) {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	let bytes = 0;
	for await (const chunk of createReadStream(filePath)) {
		hash?.update(chunk);
		bytes += chunk.byteLength;
		const text = decoder.write(chunk);
		let start = 0;
		for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", start)) {
			accept(pending + text.slice(start, i));
			pending = "";
			start = i + 1;
		}
		pending += text.slice(start);
	}
	accept(pending + decoder.end());
	return bytes;
}

export function validateBackupFileEffect(
	repoPath: string,
	relative: string,
	joins: ReturnType<typeof createBackupLayoutValidator> | undefined,
	revisions?: { connected: boolean },
) {
	return Effect.gen(function* () {
		const filePath = yield* trySync(() =>
			resolveBackupFilePath(repoPath, relative),
		);
		yield* assertReadableBackupFileEffect(repoPath, filePath, relative);
		return yield* tryPromise(async () => {
			const errors: string[] = [];
			const layout = joins
				? parseBackupLayoutPath(logicalBackupShardPath(relative))
				: undefined;
			const inspect =
				revisions &&
				logicalBackupShardPath(relative) === "data/tweet_revisions.jsonl";
			const hash = createHash("sha256");
			let rows = 0;
			const bytes = await scanLines(
				filePath,
				(line) => {
					if (!line.length) return;
					rows++;
					try {
						const row = JSON.parse(line) as BackupJsonRecord;
						if (layout) joins?.add(layout, row);
						if (inspect && row.root_tweet_id !== row.revision_id)
							revisions.connected = true;
					} catch (error) {
						if (errors.length < 20)
							errors.push(`${relative}:${rows}: ${toError(error).message}`);
					}
				},
				hash,
			);
			return {
				file: { path: relative, rows, sha256: hash.digest("hex"), bytes },
				errors,
			};
		});
	});
}

export function stageBackupImportEffect(
	scratch: Database,
	repoPath: string,
	manifest: BackupManifest,
	previous?: BackupManifest,
) {
	return Effect.gen(function* () {
		const joins = yield* trySync(() => createBackupLayoutValidator(scratch));
		const insert = yield* trySync(() => {
			scratch.exec(`create table input(name text, identity text, payload text);
				create index input_order on input(name)`);
			return scratch.prepare("insert into input values(?,?,?)");
		});
		const applied = new Map(
			previous?.files.map((file) => [file.path, file.sha256]),
		);
		const source = new BackupSource();
		let partial = false;
		for (const { path: relative, sha256 } of [...manifest.files].sort((a, b) =>
			a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
		)) {
			if (!relative.startsWith("data/")) continue;
			const { codec, layout } = yield* trySync(() =>
				backupShardForPath(relative, manifest.schemaVersion),
			);
			// Singleton revisions only fill missing payloads and advance timestamps.
			// Never omit members of a graph or either half of a schema 9 join.
			if (
				manifest.schemaVersion === 8 &&
				applied.get(relative) === sha256 &&
				(codec.name === "tweet_revisions" || codec.name === "fxtwitter_fetches")
			) {
				partial = true;
				continue;
			}
			const filePath = yield* trySync(() =>
				resolveBackupFilePath(repoPath, relative),
			);
			yield* assertReadableBackupFileEffect(repoPath, filePath, relative);
			yield* tryPromise(() =>
				scanLines(filePath, (line) => {
					if (!line.trim()) return;
					const row = JSON.parse(line) as BackupJsonRecord;
					const identity = layout ? joins.add(layout, row, line) : null;
					if (!layout?.observation) {
						source.observe(codec.name, row);
						insert.run(codec.name, identity, line);
					}
				}),
			);
		}
		yield* trySync(joins.finish);
		return { partial, source };
	});
}

export function* inputRows(
	scratch: Database,
	table: string,
	translate?: (name: string, row: BackupJsonRecord) => BackupJsonRecord,
) {
	const rows = scratch
		.prepare(`
		select input.payload, k.observation from input
		left join layout_keys k on k.name=input.name and k.identity=input.identity
		where input.name=? order by input.rowid
	`)
		.iterate(table) as Iterable<{
		payload: string;
		observation: string | null;
	}>;
	for (const { payload, observation } of rows) {
		const row = JSON.parse(payload) as BackupJsonRecord;
		if (observation) Object.assign(row, JSON.parse(observation));
		yield translate ? translate(table, row) : row;
	}
}
