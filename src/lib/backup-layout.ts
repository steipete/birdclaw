import type { Database } from "./sqlite";
import { createHash } from "node:crypto";
import type { BackupJsonRecord, BackupJsonValue } from "./backup-table-codecs";

type Layout = {
	table: string;
	keys: string[];
	observations?: string[];
	partition: "tweet" | "profile";
	kinds?: string[];
};

// Physical layout only. Reassembled rows still use the existing database merge codecs.
const layouts: Record<string, Layout> = {
	profiles: { table: "profiles", keys: ["id"], partition: "profile" },
	profile_snapshots: {
		table: "profile_snapshots",
		keys: ["profile_id", "snapshot_hash"],
		observations: ["last_seen_at"],
		partition: "profile",
	},
	tweets: {
		table: "tweets",
		keys: ["id"],
		observations: ["like_count"],
		partition: "tweet",
	},
	tweet_revisions: {
		table: "tweet_revisions",
		keys: ["revision_id"],
		observations: ["observed_at"],
		partition: "tweet",
	},
	collections: {
		table: "tweet_collections",
		keys: ["account_id", "tweet_id", "kind"],
		observations: ["updated_at"],
		partition: "tweet",
		kinds: ["likes", "bookmarks", "unknown"],
	},
	timeline_edges: {
		table: "tweet_account_edges",
		keys: ["account_id", "tweet_id", "kind"],
		observations: ["last_seen_at", "updated_at", "seen_count"],
		partition: "tweet",
		kinds: ["home", "mention", "authored", "search", "unknown"],
	},
	dms: { table: "dm_messages", keys: ["id"], partition: "tweet" },
};
const byTable = new Map(
	Object.entries(layouts).map(([alias, layout]) => [
		layout.table,
		{ alias, ...layout },
	]),
);
const prefix = "data/v9/";

function bucket(value: BackupJsonValue | undefined) {
	return createHash("sha256")
		.update(String(value ?? ""))
		.digest("hex")
		.slice(0, 2);
}

function day(value: BackupJsonValue | undefined) {
	if (typeof value !== "string") return undefined;
	// Legacy dates and SQLite timestamps without an offset use UTC on every machine.
	const match =
		/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?) ?(Z|[+-]\d{2}:?\d{2})?)?$/iu.exec(
			value.trim(),
		);
	if (!match || match[1].startsWith("1970-")) return undefined;
	const [, date, clock = "00:00:00", zone = "Z"] = match;
	const midnight = Date.parse(`${date}T00:00:00Z`);
	if (
		!Number.isFinite(midnight) ||
		new Date(midnight).toISOString().slice(0, 10) !== date
	)
		return undefined;
	const time = Date.parse(`${date}T${clock}${zone.toUpperCase()}`);
	if (!Number.isFinite(time)) return undefined;
	const utcDay = new Date(time).toISOString().slice(0, 10);
	return /^\d{4}-\d{2}-\d{2}$/u.test(utcDay) ? utcDay : undefined;
}

function key(row: BackupJsonRecord, layout: Layout) {
	return JSON.stringify(
		layout.keys.map((field) => {
			const value = row[field];
			if (typeof value !== "string" || !value)
				throw new Error(`Missing backup row key: ${layout.table}.${field}`);
			return value;
		}),
	);
}

export function partitionedBackupTable(table: string) {
	return byTable.has(table);
}

export function parseBackupLayoutPath(path: string) {
	if (!path.startsWith(prefix)) return undefined;
	const [alias, ...parts] = path.slice(prefix.length).split("/");
	const layout =
		alias && Object.hasOwn(layouts, alias) ? layouts[alias] : undefined;
	const kind = layout?.kinds ? parts.shift() : undefined;
	const filename = parts[0] ?? "";
	const observation = filename.endsWith(".observations.jsonl");
	const partition = filename.replace(/(?:\.observations)?\.jsonl$/u, "");
	const validPartition = observation
		? /^(?:\d{4}-\d{2}-\d{2}|unknown)$/u.test(partition)
		: layout?.partition === "profile"
			? /^[a-f0-9]{2}$/u.test(partition)
			: /^(?:\d{4}-\d{2}-\d{2}|unknown-[a-f0-9]{2})$/u.test(partition);
	if (
		!layout ||
		parts.length !== 1 ||
		!filename.endsWith(".jsonl") ||
		!validPartition ||
		(layout.kinds && !layout.kinds.includes(kind ?? "")) ||
		(observation && !layout.observations)
	) {
		throw new Error(`Invalid schema-9 backup path: ${path}`);
	}
	return { ...layout, observation, kind };
}

export function partitionBackupRow(
	table: string,
	row: BackupJsonRecord,
	createdAt: BackupJsonValue | undefined,
	observedAt: string | undefined,
) {
	const layout = byTable.get(table)!;
	const identity = key(row, layout);
	const id = row.tweet_id ?? row.revision_id ?? row.id;
	const partition =
		layout.partition === "profile"
			? bucket(row.profile_id ?? row.id)
			: (day(createdAt) ?? `unknown-${bucket(id)}`);
	const kind = layout.kinds
		? `${layout.kinds.includes(String(row.kind)) ? row.kind : "unknown"}/`
		: "";
	const base = `${prefix}${layout.alias}/${kind}`;

	const parts = [{ path: `${base}${partition}.jsonl`, value: row }];
	if (!layout.observations) return { identity, parts };
	const body: BackupJsonRecord = {};
	const observation: BackupJsonRecord = {};
	for (const field of layout.keys) observation[field] = row[field];
	for (const [field, value] of Object.entries(row)) {
		(layout.observations.includes(field) ? observation : body)[field] = value;
	}
	const clock =
		row.last_seen_at ??
		row.updated_at ??
		row.observed_at ??
		observedAt ??
		row.created_at;

	parts[0].value = body;
	parts.push({
		path: `${base}${day(clock) ?? "unknown"}.observations.jsonl`,
		value: observation,
	});
	return { identity, parts };
}

function checkedKey(
	row: BackupJsonRecord,
	layout: Layout,
	observation: boolean,
) {
	const identity = key(row, layout);
	const fields = layout.observations;
	if (!observation) {
		if (fields?.some((field) => field in row))
			throw new Error(`Observation field in backup body: ${layout.table}`);
	} else if (
		!fields ||
		Object.keys(row).some(
			(field) => !layout.keys.includes(field) && !fields.includes(field),
		) ||
		fields.some((field) => !(field in row))
	) {
		throw new Error(`Invalid backup observation fields: ${layout.table}`);
	}
	return identity;
}

// Match halves in either file order. Validation needs only keys, while
// import also stores the small observation payload for the eventual join.
export function createBackupLayoutValidator(scratch: Database) {
	scratch.exec(`create table layout_keys (
		name text, identity text, body integer, observation text,
		primary key (name, identity)
	) without rowid`);
	const body = scratch.prepare(`insert into layout_keys(name,identity,body)
		values (?, ?, 1) on conflict do update set body=1 where body is null`);
	const observation =
		scratch.prepare(`insert into layout_keys(name,identity,observation)
		values (?, ?, ?) on conflict do update set observation=excluded.observation where observation is null`);
	const tables = new Set<string>();
	return {
		add(
			layout: NonNullable<ReturnType<typeof parseBackupLayoutPath>>,
			row: BackupJsonRecord,
			payload = "",
		) {
			const identity = checkedKey(row, layout, layout.observation);
			tables.add(layout.table);
			const result = layout.observation
				? observation.run(layout.table, identity, payload)
				: body.run(layout.table, identity);
			if (!result.changes)
				throw new Error(
					`Duplicate backup ${layout.observation ? "observation" : "body"}: ${layout.table}`,
				);
			return identity;
		},
		finish() {
			for (const table of tables) {
				if (!byTable.get(table)?.observations) continue;
				if (
					scratch
						.prepare(
							"select 1 from layout_keys where name=? and body is null limit 1",
						)
						.get(table)
				)
					throw new Error(`Orphan backup observation: ${table}`);
				if (
					scratch
						.prepare(
							"select 1 from layout_keys where name=? and observation is null limit 1",
						)
						.get(table)
				)
					throw new Error(`Missing backup observations: ${table}`);
			}
		},
	};
}
