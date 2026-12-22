import { randomUUID } from "node:crypto";
import type { BackupManifest } from "./backup";
import { readSyncCache, writeSyncCache, deleteSyncCache } from "./sync-cache";
import type { Database } from "./sqlite";

// Independent of automatic check freshness and of Git push retry receipts.
const key = "backup:applied:v1";

export function appliedBackup(db: Database) {
	const value = readSyncCache<BackupManifest>(key, db)?.value;
	return (value?.schemaVersion === 8 || value?.schemaVersion === 9) &&
		typeof value.backupHash === "string" &&
		Array.isArray(value.files) &&
		value.files.every(
			(file) =>
				typeof file?.path === "string" && typeof file.sha256 === "string",
		)
		? value
		: undefined;
}

export function forgetAppliedBackup(db: Database) {
	deleteSyncCache(key, db);
}

export function rememberImport(db: Database, manifest: BackupManifest) {
	writeSyncCache(key, manifest, db);
}

export class BackupStateChanged extends Error {
	constructor() {
		super("Local backup state changed during sync. Retry backup sync.");
	}
}

// The token must survive from the merge decision through the export snapshot.
// An interrupted push leaves a token, never an applied manifest.
export function beginPublication(db: Database, expectedHash?: string) {
	if (!expectedHash && db.readOnly) return;
	const token = randomUUID();
	db.transaction(() => {
		if (
			expectedHash &&
			readSyncCache<BackupManifest>(key, db)?.value?.backupHash !== expectedHash
		)
			throw new BackupStateChanged();
		writeSyncCache(key, token, db);
	})();
	return {
		checkSnapshot() {
			if (expectedHash && readSyncCache<string>(key, db)?.value !== token)
				throw new BackupStateChanged();
		},
		published(manifest: BackupManifest) {
			db.prepare(
				"update sync_cache set value_json=? where cache_key=? and value_json=?",
			).run(JSON.stringify(manifest), key, JSON.stringify(token));
		},
	};
}
