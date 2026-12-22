import type { BackupJsonRecord } from "./backup-table-codecs";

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

// Validate joins in either file order without retaining the content of every shard.
export function createBackupLayoutValidator() {
	const tables = new Map<
		string,
		{ bodies: Set<string>; observations: Set<string> }
	>();
	return {
		add(
			layout: NonNullable<ReturnType<typeof parseBackupLayoutPath>>,
			row: BackupJsonRecord,
		) {
			const identity = checkedKey(row, layout, layout.observation);
			let group = tables.get(layout.table);
			if (!group) {
				group = { bodies: new Set(), observations: new Set() };
				tables.set(layout.table, group);
			}
			const keys = layout.observation ? group.observations : group.bodies;
			if (keys.has(identity))
				throw new Error(
					`Duplicate backup ${layout.observation ? "observation" : "body"}: ${layout.table}`,
				);
			keys.add(identity);
		},
		finish() {
			for (const [table, { bodies, observations }] of tables) {
				if (!byTable.get(table)?.observations) continue;
				for (const identity of observations) {
					if (!bodies.has(identity))
						throw new Error(`Orphan backup observation: ${table}`);
				}
				if (observations.size !== bodies.size)
					throw new Error(`Missing backup observations: ${table}`);
			}
		},
	};
}

export function reassembleBackupRows(
	table: string,
	bodies: BackupJsonRecord[],
	observations: BackupJsonRecord[],
) {
	const layout = byTable.get(table);
	if (!layout) return bodies;
	const byKey = new Map<string, BackupJsonRecord>();
	for (const row of bodies) {
		const identity = checkedKey(row, layout, false);
		if (byKey.has(identity)) throw new Error(`Duplicate backup body: ${table}`);
		byKey.set(identity, { ...row });
	}
	const rows = [...byKey.values()];
	for (const row of observations) {
		const identity = checkedKey(row, layout, true);
		const body = byKey.get(identity);
		if (!body)
			throw new Error(`Orphan or duplicate backup observation: ${table}`);
		Object.assign(body, row);
		byKey.delete(identity);
	}
	if (layout.observations && byKey.size)
		throw new Error(`Missing backup observations: ${table}`);
	return rows;
}
