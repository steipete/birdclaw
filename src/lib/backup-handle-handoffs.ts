import type { BackupJsonRecord as Row } from "./backup-table-codecs";
import { recordProfileSnapshot } from "./profile-history";
import { profileHandleKey } from "./profile-row";
import type { Database } from "./sqlite";

// A failed merge may have protected local messages from a second account.
// Compare the account keys *after* BackupSource has translated incoming IDs.
export function checkHandoffReferences(
	db: Database,
	read: (name: string) => Iterable<Row>,
	collision: Error,
) {
	for (const [name, columns] of [
		["accounts", ["external_user_id"]],
		["dm_conversations", ["account_id", "participant_profile_id"]],
		["dm_messages", ["conversation_id", "sender_profile_id", "direction"]],
	] as const) {
		const changed = db.prepare(
			`select 1 from ${name} where id=? and (${columns.map((key) => `${key} is not ?`).join(" or ")})`,
		);
		for (const row of read(name)) {
			if (changed.get(row.id, ...columns.map((key) => row[key] ?? null)))
				throw collision;
		}
	}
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
		create table matched(id text primary key, handle text unique, changed integer, payload text) without rowid;
	`);
	if (
		scratch
			.prepare("select 1 from owners group by handle having count(*)>1 limit 1")
			.get()
	)
		throw collision;
	const put = scratch.prepare("insert or ignore into claims values(?,?,?,?,?)");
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
	const claimant = scratch.prepare(
		"select id from owners where handle=? and id<>?",
	);
	let contested = false;
	for (const row of db
		.prepare("select * from profiles")
		.iterate() as Iterable<Row>) {
		const other = claimant.get(profileHandleKey(String(row.handle)), row.id) as
			| { id: string }
			| undefined;
		if (other) {
			if (!imported.get(other.id)) throw collision;
			contested = true;
		}
		if (other || imported.get(row.id)) claim(row, false);
	}
	if (!contested) throw collision;

	// Both endpoints prefer the most recent observation. In this order
	// each remaining edge is the first choice for both its endpoints.
	// Unique keys claim each profile and handle once, without a JS graph.
	scratch.exec(`
		insert or ignore into matched
			select id,handle,incoming,payload from claims order by seen desc,incoming,id;
	`);

	// Release all losing handles before the first upsert, including swaps
	// across batch boundaries. Retain undated history at the epoch.
	const displaced = scratch.prepare(`
		select c.id, c.seen from claims c left join matched m using(id)
		where c.incoming=0 and c.handle is not m.handle order by c.id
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
		scratch.prepare(`insert into matched select id,?,1,json_set(payload,'$.handle',?)
		from claims where id=? order by seen desc,incoming limit 1`);
	for (const { id } of unassigned.iterate() as Iterable<{ id: string }>) {
		const local = db
			.prepare("select handle from profiles where id=?")
			.get(id) as { handle: string } | undefined;
		const handle = local?.handle ?? reserve(id, "stub");
		fallback.run(handle, handle, id);
	}
}
