import type { Database } from "./sqlite";
import type { BackupJsonRecord } from "./backup-table-codecs";
import { partitionBackupRow } from "./backup-layout";

// Content and observation order is by logical primary key, independent of
// codec order. Keep the external sort and its payloads off the source database.
export function createPartitionWriter(db: Database, scratch: Database) {
	scratch.exec(
		"create table partitions(path text, identity blob, payload text)",
	);
	const insert = scratch.prepare("insert into partitions values(?,?,?)");
	const created = db.prepare("select created_at from tweets where id=?");
	const observed = db.prepare(
		"select observed_at from tweet_revisions where revision_id=?",
	);
	return {
		stage(table: string, row: BackupJsonRecord) {
			const id = row.tweet_id ?? row.revision_id;
			const createdAt =
				id == null
					? row.created_at
					: (created.get(id) as { created_at: string } | undefined)?.created_at;
			const observedAt =
				table === "tweets"
					? (observed.get(row.id) as { observed_at: string } | undefined)
							?.observed_at
					: undefined;
			const { identity, parts } = partitionBackupRow(
				table,
				row,
				createdAt,
				observedAt,
			);
			// Big-endian code units reproduce JS string comparison for non-ASCII IDs.
			const sortKey = Buffer.from(identity, "utf16le").swap16();
			for (const { path, value } of parts)
				insert.run(path, sortKey, JSON.stringify(value));
		},
		drain(append: (relativePath: string, row: BackupJsonRecord) => void) {
			scratch.exec("create index partition_order on partitions(path,identity)");
			const rows = scratch
				.prepare(
					"select path,payload from partitions order by path,identity,rowid",
				)
				.iterate() as Iterable<{ path: string; payload: string }>;
			for (const row of rows)
				append(row.path, JSON.parse(row.payload) as BackupJsonRecord);
		},
	};
}
