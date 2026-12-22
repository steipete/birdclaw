import { withBackupScratch } from "./backup-input";
import { partitionedBackupTable } from "./backup-layout";
import { createPartitionWriter } from "./backup-partitions";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import type { Database } from "./sqlite";
import { requestPassiveCheckpoint } from "./db";
import type { BackupFileManifest } from "./backup";
import {
	assertBackupPathInsideRealRootEffect,
	assertNoSymlinkAncestorEffect,
	durableMkdir,
	durableRename,
	resolveBackupFilePath,
} from "./backup-filesystem";
import {
	BACKUP_TABLE_CODECS,
	type BackupJsonRecord as JsonRecord,
	type BackupJsonValue as JsonValue,
} from "./backup-table-codecs";
import { tryPromise, trySync } from "./effect-runtime";

export function toJsonRecord(row: Record<string, unknown>): JsonRecord {
	const result: JsonRecord = {};
	for (const [key, value] of Object.entries(row)) {
		if (
			value === null ||
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
		) {
			result[key] = value;
			continue;
		}
		result[key] = JSON.parse(JSON.stringify(value)) as JsonValue;
	}
	return result;
}
const jsonlKeyOrderCache = new Map<string, string[]>();

function jsonlStringify(row: JsonRecord): string {
	const keys = Object.keys(row);
	const signature = keys.join("\0");
	let sortedKeys = jsonlKeyOrderCache.get(signature);
	if (!sortedKeys) {
		sortedKeys = [...keys].sort();
		jsonlKeyOrderCache.set(signature, sortedKeys);
	}
	return `{${sortedKeys
		.map(
			(key) =>
				`${JSON.stringify(key)}:${escapeJsonLineSeparators(JSON.stringify(row[key]))}`,
		)
		.join(",")}}`;
}

function escapeJsonLineSeparators(value: string) {
	return value.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function partPath(relativePath: string, partNumber: number) {
	if (!relativePath.endsWith(".jsonl")) {
		throw new Error(`Backup shard path must end in .jsonl: ${relativePath}`);
	}
	return relativePath.replace(
		/\.jsonl$/u,
		`.part-${String(partNumber).padStart(4, "0")}.jsonl`,
	);
}

function newPart(stagingPath: string, number: number) {
	return {
		// Orphan recovery only accepts managed entries at the staging root.
		temporary: path.join(stagingPath, "data", `shard-${number}`),
		rows: 0,
		bytes: 0,
		written: false,
		hash: createHash("sha256"),
	};
}

type Part = ReturnType<typeof newPart>;

function stageShards(
	db: Database,
	scratch: Database,
	stagingPath: string,
	maxBytes: number,
) {
	const shards = new Map<string, { parts: Part[]; rows: number }>();
	let partCount = 0;
	// Only the active part buffers bytes. Non-contiguous years (notably
	// "unknown") can resume without keeping a descriptor per shard.
	let active: Part | undefined;
	let buffer = "";
	let bufferedBytes = 0;
	function flush() {
		if (!active || !bufferedBytes) return;
		const fd = openSync(
			active.temporary,
			active.written
				? constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW
				: "wx",
			0o600,
		);
		try {
			writeFileSync(fd, buffer);
		} finally {
			closeSync(fd);
		}
		active.written = true;
		buffer = "";
		bufferedBytes = 0;
	}
	function append(relativePath: string, row: JsonRecord) {
		let shard = shards.get(relativePath);
		if (!shard) {
			shard = { parts: [], rows: 0 };
			shards.set(relativePath, shard);
		}
		const line = jsonlStringify(row) + "\n";
		const bytes = Buffer.byteLength(line);
		shard.rows++;
		if (bytes > maxBytes) {
			throw new Error(
				`Backup row exceeds shard byte limit: ${relativePath}:${shard.rows} is ${bytes} bytes (limit ${maxBytes})`,
			);
		}
		let part = shard.parts.at(-1);
		if (!part || part.bytes + bytes > maxBytes) {
			part = newPart(stagingPath, partCount++);
			shard.parts.push(part);
		}
		if (part !== active || bufferedBytes + bytes > 256 * 1024) flush();
		active = part;
		buffer += line;
		bufferedBytes += bytes;
		part.rows++;
		part.bytes += bytes;
		part.hash.update(line);
	}

	const partitions = createPartitionWriter(db, scratch);
	db.readTransaction(() => {
		for (const codec of BACKUP_TABLE_CODECS) {
			for (const raw of db.prepare(codec.exportSql).iterate()) {
				const row = toJsonRecord(raw as Record<string, unknown>);
				if (partitionedBackupTable(codec.name))
					partitions.stage(codec.name, row);
				else append(codec.shardPath(row), row);
			}
		}
	})();
	requestPassiveCheckpoint(db);
	partitions.drain(append);
	flush();
	// Hash buckets such as aa and ab must sort identically in every locale.
	return [...shards.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function writeBackupShardsEffect(
	db: Database,
	stagingPath: string,
	maxBytes: number,
) {
	return Effect.gen(function* () {
		const data = path.join(stagingPath, "data");
		yield* assertNoSymlinkAncestorEffect(stagingPath, data);
		yield* assertBackupPathInsideRealRootEffect(stagingPath, data);
		const shards = yield* withBackupScratch((scratch) =>
			trySync(() => stageShards(db, scratch, stagingPath, maxBytes)),
		);
		// Release the WAL snapshot before syncing files, validation or publication.
		const files: BackupFileManifest[] = [];
		for (const [logicalPath, { parts }] of shards) {
			for (const [index, part] of parts.entries()) {
				const relative =
					parts.length === 1 ? logicalPath : partPath(logicalPath, index + 1);
				const target = yield* trySync(() =>
					resolveBackupFilePath(stagingPath, relative),
				);
				const directory = path.dirname(target);
				yield* assertNoSymlinkAncestorEffect(stagingPath, directory);
				yield* tryPromise(() => durableMkdir(directory));
				yield* assertNoSymlinkAncestorEffect(stagingPath, target);
				yield* assertBackupPathInsideRealRootEffect(stagingPath, directory);
				yield* tryPromise(async () => {
					const handle = await fs.open(
						part.temporary,
						constants.O_RDONLY | constants.O_NOFOLLOW,
					);
					try {
						await handle.sync();
					} finally {
						await handle.close();
					}
					await durableRename(part.temporary, target);
				});
				files.push({
					path: relative,
					rows: part.rows,
					sha256: part.hash.digest("hex"),
					bytes: part.bytes,
				});
			}
		}
		return files;
	});
}
