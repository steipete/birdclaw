import type { Database } from "./sqlite";
import type { BackupImportMode, BackupManifest } from "./backup";
import { type BackupSource, rememberBackupOwner } from "./backup-identity";
import { inputRows } from "./backup-input";
import { readSyncCache, writeSyncCache, deleteSyncCache } from "./sync-cache";
import {
	guardHandoffReferences,
	type BackupHandoff,
} from "./backup-handle-handoffs";
import {
	BACKUP_TABLE_CODECS,
	adaptLegacyTweetState,
	type BackupJsonRecord as JsonRecord,
} from "./backup-table-codecs";
import { getImportRepository } from "./import-repository";
import { resolveLiveSyncAccount } from "./live-sync-engine";
import {
	finalizeBackupProfileRows,
	reconcileBackupProfileRows,
	type BackupLegacyProfileMergePlan,
} from "./profile-identity";
import {
	mergeTweetRevisionChain,
	reconcileTweetTombstones,
} from "./tweet-retention";

function migrateLegacyTweets(scratch: Database) {
	scratch.exec(
		"create table legacy_keys(name text, identity text, primary key(name,identity)) without rowid",
	);
	const remember = scratch.prepare(
		"insert or ignore into legacy_keys values(?,?)",
	);
	const add = scratch.prepare("insert into input(name,payload) values(?,?)");
	function record(table: string, row: JsonRecord) {
		return remember.run(
			table,
			JSON.stringify([row.account_id, row.tweet_id, row.kind]),
		).changes;
	}
	for (const table of ["tweet_collections", "tweet_account_edges"]) {
		for (const row of inputRows(scratch, table)) record(table, row);
	}
	for (const tweet of inputRows(scratch, "tweets")) {
		const { collections, timelineEdges } = adaptLegacyTweetState(
			1,
			[tweet],
			[],
			[],
		);
		for (const row of collections)
			if (record("tweet_collections", row))
				add.run("tweet_collections", JSON.stringify(row));
		for (const row of timelineEdges)
			if (record("tweet_account_edges", row))
				add.run("tweet_account_edges", JSON.stringify(row));
	}
}

function* revisionEdges(scratch: Database, version: number) {
	yield* inputRows(scratch, "tweet_revision_edges");
	if (version >= 7) return;
	// Before schema 7 every member of a rank followed the first ID of
	// the previous rank. Ties don't imply any ordering within a rank.
	const ordered = scratch
		.prepare("select * from revisions order by root, rank, id")
		.iterate() as Iterable<{
		root: string;
		rank: number;
		id: string;
		seen: string;
	}>;
	let previous: string | undefined;
	let first: string | undefined;
	let root: string | undefined;
	let rank: number | undefined;
	for (const row of ordered) {
		if (root !== row.root || rank !== row.rank) {
			previous = root === row.root ? first : undefined;
			root = row.root;
			rank = row.rank;
			first = row.id;
		}
		if (previous !== undefined)
			yield {
				older_revision_id: previous,
				newer_revision_id: row.id,
				source: "backup_migration",
				observed_at: row.seen,
			};
	}
}

function reconcileRevisions(db: Database, scratch: Database) {
	// Skip canonical singletons and load only one connected chain at a time.
	const roots = scratch
		.prepare(`
		select r.root from revisions r left join connected c on c.id=r.id
		group by r.root having count(*)>1 or min(r.id)<>r.root or count(c.id)>0
		order by min(r.rowid)
	`)
		.iterate() as Iterable<{ root: string }>;
	const members = scratch.prepare(
		"select id from revisions where root=? order by rowid",
	);
	const seen = scratch.prepare("select 1 from processed where id=?");
	const mark = scratch.prepare("insert or ignore into processed values(?)");
	for (const { root } of roots) {
		const ids = (members.all(root) as { id: string }[]).map((row) => row.id);
		if (ids.some((id) => seen.get(id))) continue;
		for (const id of mergeTweetRevisionChain(db, ids)) mark.run(id);
	}
}

// A snapshot already present locally cannot prove a previous retry. Keep
// one local receipt, independent of sync's applied-file and push state.
const handoffKey = "backup:handle-handoff:v1";

export function mergeBackupRows(
	db: Database,
	scratch: Database,
	manifest: BackupManifest,
	mode: BackupImportMode,
	repoPath: string,
	source: BackupSource,
) {
	if (mode !== "merge" || manifest.schemaVersion !== 8)
		return applyBackupRows(db, scratch, manifest, mode, repoPath, source);

	const generation = JSON.stringify([manifest.backupHash, manifest.selfUserId]);
	const stored = readSyncCache<unknown>(handoffKey, db)?.value;
	const previous = Array.isArray(stored)
		? stored.filter((item): item is string => typeof item === "string")
		: typeof stored === "string"
			? [stored]
			: [];
	const hasReceipt = previous.includes(generation);
	const replay = hasReceipt
		? {
				scratch,
				retry: false,
				error: new Error(
					"Cannot safely reconcile profile or account evidence on backup replay. Nothing was changed.",
				),
			}
		: undefined;
	// A receipt never skips any table or authorizes an ownership change.
	const apply = (handoff?: BackupHandoff) =>
		applyBackupRows(db, scratch, manifest, mode, repoPath, source, handoff);

	// Keep the writer lock and the original staged input. Both databases
	// must roll back, including the scratch tables built while merging.
	try {
		db.transaction(scratch.transaction(() => apply(replay)))();
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!("errcode" in error) ||
			error.errcode !== 2067 || // SQLITE_CONSTRAINT_UNIQUE
			error.message !== "UNIQUE constraint failed: profiles.handle"
		)
			throw error;
		apply({ scratch, retry: true, error });
		if (!hasReceipt) writeSyncCache(handoffKey, [...previous, generation], db);
		return;
	}
}

function applyBackupRows(
	db: Database,
	scratch: Database,
	manifest: BackupManifest,
	mode: BackupImportMode,
	repoPath: string,
	source: BackupSource,
	handoff?: BackupHandoff,
) {
	const version = manifest.schemaVersion;
	const repository = getImportRepository(db);
	if (mode === "replace") {
		repository.clearBackupImport();
		deleteSyncCache(handoffKey, db);
		rememberBackupOwner(db, manifest);
	}
	const translation =
		mode === "merge" ? source.prepare(db, manifest, repoPath) : undefined;
	const read = (table: string) =>
		inputRows(scratch, table, translation?.translate);
	const verifyReferences = handoff && guardHandoffReferences(db, read, handoff);
	if (version < 2) migrateLegacyTweets(scratch);
	scratch.exec(`
		create table revisions(root text, id text, rank integer, seen text);
		create index chain on revisions(root,rank,id);
		create table connected(id text primary key) without rowid;
		create table processed(id text primary key) without rowid;
	`);
	const revision = scratch.prepare("insert into revisions values(?,?,?,?)");
	const connect = scratch.prepare("insert or ignore into connected values(?)");
	let plans: Iterable<BackupLegacyProfileMergePlan> = [];
	const codecs = [...BACKUP_TABLE_CODECS].sort(
		(a, b) => a.merge.order - b.merge.order,
	);
	for (const { name, merge } of codecs) {
		let rows: Iterable<JsonRecord> =
			name === "tweet_revision_edges"
				? revisionEdges(scratch, version)
				: read(name);
		if (mode === "merge" && name === "profiles") {
			const prepared = reconcileBackupProfileRows({
				db,
				scratch,
				foreignSelf: translation?.foreignSelf,
				handoff,
				profileRows: () => read("profiles"),
				profileSnapshotRows: read("profile_snapshots"),
				selectedAccount: db.prepare("select 1 from accounts limit 1").get()
					? resolveLiveSyncAccount(db)
					: undefined,
			});
			rows = prepared.rows;
			plans = prepared.legacyProfileMergePlans;
		}
		// Large FTS batches replace the entire batch. Compare existing text
		// instead when a merge is likely to encounter already indexed rows.
		const batchLimit = mode === "merge" && merge.searchKind ? 2048 : 4096;
		let batch: JsonRecord[] = [];
		let size = 0;
		function flush() {
			if (!batch.length) return;
			const values = merge.transform?.(batch) ?? batch;
			repository.insertRows(merge.sql, values, merge.columns);
			if (merge.searchKind)
				repository.refreshSearchRows(merge.searchKind, values);
			batch = [];
			size = 0;
		}
		for (const row of rows) {
			if (
				name === "tweet_revisions" &&
				typeof row.root_tweet_id === "string" &&
				typeof row.revision_id === "string" &&
				typeof row.revision_index === "number"
			) {
				revision.run(
					row.root_tweet_id,
					row.revision_id,
					row.revision_index,
					typeof row.observed_at === "string"
						? row.observed_at
						: new Date(0).toISOString(),
				);
			}
			if (name === "tweet_revision_edges") {
				for (const id of [row.older_revision_id, row.newer_revision_id])
					if (typeof id === "string") connect.run(id);
			}
			batch.push(row);
			for (const field of Object.values(row))
				if (typeof field === "string") size += field.length;
			if (batch.length >= batchLimit || size >= 2 * 1024 * 1024) flush();
		}
		flush();
	}
	if (mode === "merge")
		finalizeBackupProfileRows({
			db,
			legacyProfileMergePlans: plans,
			handoff,
			foreignSelf: translation?.foreignSelf,
		});
	verifyReferences?.();
	reconcileRevisions(db, scratch);
	reconcileTweetTombstones(db);
}
