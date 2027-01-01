import type { BackupJsonRecord as Row } from "./backup-table-codecs";
import { recordProfileSnapshot } from "./profile-history";
import { profileHandleKey } from "./profile-row";
import type { Database } from "./sqlite";

// Present only after a failed merge or on replay of the same generation.
export interface BackupHandoff {
	scratch: Database;
	retry: boolean;
	error: Error;
}

// A failed merge may have protected local messages from a second account.
// Compare the account keys *after* BackupSource has translated incoming IDs.
export function guardHandoffReferences(
	db: Database,
	read: (name: string) => Iterable<Row>,
	{ scratch, retry, error }: BackupHandoff,
) {
	// The first retry may fold an incoming alias. Its original spelling can
	// differ from the stored ID on replay. Check the final identity in that
	// case, inside the write transaction, without staging message contents.
	scratch.exec("create table shared_refs (name text, args text)");
	const save = scratch.prepare("insert into shared_refs values(?,?)");
	const verify = new Map<string, ReturnType<Database["prepare"]>>();
	for (const [name, keys, columns] of [
		["accounts", ["id"], ["external_user_id"]],
		["dm_conversations", ["id"], ["account_id", "participant_profile_id"]],
		[
			"dm_messages",
			["id"],
			["conversation_id", "sender_profile_id", "direction"],
		],
		["tweets", ["id"], ["author_profile_id"]],
		["follow_snapshots", ["id"], ["account_id", "direction"]],
		[
			"follow_snapshot_members",
			["snapshot_id", "profile_id"],
			["external_user_id"],
		],
		[
			"follow_edges",
			["account_id", "direction", "profile_id"],
			["external_user_id"],
		],
		[
			"follow_events",
			["id"],
			["account_id", "profile_id", "external_user_id", "direction"],
		],
		[
			"x_lists",
			["account_id", "list_id"],
			["owner_profile_id", "owner_external_user_id"],
		],
		[
			"x_list_members",
			["account_id", "list_id", "profile_id"],
			["external_user_id"],
		],
	] as const) {
		const key = keys.map((field) => field + "=?").join(" and ");
		const changed = db.prepare(
			`select ${columns.join(",")} from ${name} where ${key}
			 and (${columns.map((field) => `${field} is not ?`).join(" or ")})`,
		);
		const fields = [...keys, ...columns];
		for (const row of read(name)) {
			const previous = changed.get(
				...fields.map((field) => row[field] ?? null),
			) as Row | undefined;
			if (!previous) continue;
			if (retry) throw error;
			if (!verify.has(name))
				verify.set(
					name,
					db.prepare(
						`select 1 from ${name} where ${key} and ${columns.map((field) => field + " is ?").join(" and ")}`,
					),
				);
			save.run(
				name,
				JSON.stringify([
					...keys.map((k) => row[k]),
					...columns.map((k) => previous[k]),
				]),
			);
		}
	}
	return () => {
		for (const { name, args } of scratch
			.prepare("select * from shared_refs")
			.iterate() as Iterable<{ name: string; args: string }>) {
			if (!verify.get(name)?.get(...JSON.parse(args))) throw error;
		}
	};
}

export function recordPaddedLocalHandle(
	put: ReturnType<Database["prepare"]>,
	id: string,
	rawHandle: string,
) {
	const handleKey = profileHandleKey(rawHandle);
	// Match SQLite's ASCII-only lower() so padded and non-ASCII case variants are tracked.
	const sqliteLowerRaw = rawHandle.replace(/[A-Z]/g, (c) => c.toLowerCase());
	if (handleKey !== sqliteLowerRaw && `@${handleKey}` !== sqliteLowerRaw)
		put.run(handleKey, rawHandle, id);
	return handleKey;
}

// An ordinary upsert can combine two observations (for example by keeping
// the higher follower count). On replay neither snapshot would match.
export function matchBackupHandles({
	db,
	scratch,
	rows,
	rank,
	reserve,
	collision,
}: {
	db: Database;
	scratch: Database;
	rows: Iterable<Row>;
	rank: (id: string, row: Row, incoming: boolean) => string | null | undefined;
	reserve: (id: string, kind: "stub" | "stale") => string;
	collision: Error;
}) {
	scratch.exec(`
		create table claims(id text, handle text, incoming integer, seen text, payload text,
			primary key(id,incoming), unique(handle,incoming)) without rowid;
		create table matched(id text primary key, handle text unique, changed integer, contested integer default 0, payload text) without rowid;
		create table padded_local_handles(handle text, raw text, id text);
	`);
	if (
		scratch
			.prepare("select 1 from owners group by handle having count(*)>1 limit 1")
			.get()
	)
		throw collision;
	const put = scratch.prepare("insert or ignore into claims values(?,?,?,?,?)");
	const putPadded = scratch.prepare(
		"insert into padded_local_handles values(?,?,?)",
	);
	function claim(row: Row, incoming: boolean) {
		const id = String(row.id);
		const seen = rank(id, row, incoming);
		if (seen === undefined && incoming) return; // Legacy alias.
		const handle = profileHandleKey(String(row.handle));
		if (
			seen === undefined ||
			(seen && !Number.isFinite(Date.parse(seen))) ||
			!handle ||
			!put.run(id, handle, Number(incoming), seen, JSON.stringify(row)).changes
		)
			throw collision;
	}
	for (const row of rows) claim(row, true);

	const imported = scratch.prepare(
		"select 1 from claims where id=? and incoming=1",
	);
	// Only numeric incoming claims participate in handle matching; independent
	// legacy aliases stay with the existing alias planner (PR #248).
	const claimant = scratch.prepare(
		"select id from claims where incoming=1 and handle=? and id<>? limit 1",
	);
	let contested = false;
	for (const row of db
		.prepare("select * from profiles")
		.iterate() as Iterable<Row>) {
		const handleKey = recordPaddedLocalHandle(
			putPadded,
			String(row.id),
			String(row.handle),
		);
		const other = claimant.get(handleKey, row.id) as { id: string } | undefined;
		if (other) contested = true;
		if (other || imported.get(row.id)) claim(row, false);
	}
	if (!contested) throw collision;

	// Both endpoints prefer the most recent observation. In this order
	// each remaining edge is the first choice for both its endpoints.
	// Unique keys claim each profile and handle once, without a JS graph.
	scratch.exec(`
		insert or ignore into matched(id,handle,changed,payload)
			select id,handle,incoming,payload from claims order by seen desc,incoming,id;
	`);

	// Release all losing handles before the first upsert, including swaps
	// across batch boundaries. Retain undated history at the epoch.
	const contestedIds = `select id from claims where handle in (
		select handle from claims group by handle having count(distinct id) > 1)`;
	const displaced = scratch.prepare(`
		select c.id, c.seen from claims c left join matched m using(id)
		where c.incoming=0 and c.handle is not m.handle
		and c.id in (${contestedIds}) order by c.id
	`);
	for (const { id, seen } of displaced.iterate() as Iterable<{
		id: string;
		seen: string | null;
	}>) {
		if (!seen)
			recordProfileSnapshot(
				db,
				id,
				"handle_collision",
				new Date(0).toISOString(),
			);
		db.prepare("update profiles set handle=? where id=?").run(
			reserve(id, "stale"),
			id,
		);
	}
	const unassigned = scratch.prepare(
		"select id from claims except select id from matched order by id",
	);
	const fallback =
		scratch.prepare(`insert into matched(id,handle,changed,payload) select id,?,1,json_set(payload,'$.handle',?)
		from claims where id=? order by seen desc,incoming limit 1`);
	for (const { id } of unassigned.iterate() as Iterable<{ id: string }>) {
		const local = db
			.prepare("select handle from profiles where id=?")
			.get(id) as { handle: string } | undefined;
		const handle = local?.handle ?? reserve(id, "stub");
		fallback.run(handle, handle, id);
	}
	// Only profiles participating in a handle collision with another ID need
	// the complete-state write; independent renames keep ordinary merge rules.
	scratch.exec(`update matched set contested=1 where id in (${contestedIds})`);
}
