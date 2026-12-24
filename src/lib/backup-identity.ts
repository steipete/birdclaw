import type { Database } from "./sqlite";
import type { BackupManifest } from "./backup";
import { readSyncCache, writeSyncCache } from "./sync-cache";
import {
	BACKUP_TABLE_CODECS,
	type BackupJsonRecord as Row,
} from "./backup-table-codecs";
import { getProfileRawIdentityEvidence } from "./profile-identity";
import { translateSnapshotOrganization } from "./profile-history";

const SELF = "profile_me";
const selfMarker = "backup:self-owner:v1";

function numeric(value: unknown) {
	return typeof value === "string" && /^[1-9][0-9]*$/u.test(value)
		? value
		: undefined;
}

function owner(manifestId: unknown, accounts: Row[], self: Row[]) {
	const claims = new Set([numeric(manifestId)]);
	for (const row of accounts)
		if (row.is_default === 1) claims.add(numeric(row.external_user_id));
	for (const row of self) {
		const evidence = getProfileRawIdentityEvidence(row.raw_json);
		if (evidence.kind === "contradictory") return;
		if (evidence.kind === "consistent")
			claims.add(numeric(evidence.externalUserId));
	}
	claims.delete(undefined);
	return claims.size === 1 ? claims.values().next().value : undefined;
}

// The last applied backup can be foreign. Only initialization or restore
// gives its manifest authority over this database's own alias.
export function rememberBackupOwner(db: Database, manifest: BackupManifest) {
	const id = numeric(manifest.selfUserId);
	if (id) writeSyncCache(selfMarker, id, db);
}

export function exportedSelfId(db: Database) {
	return owner(
		readSyncCache<string>(selfMarker, db)?.value,
		db
			.prepare(
				"select is_default,external_user_id from accounts where is_default=1",
			)
			.all() as Row[],
		db.prepare("select raw_json from profiles where id=?").all(SELF) as Row[],
	);
}

const profileColumns = new Map<string, string[]>(
	BACKUP_TABLE_CODECS.map(({ name, merge }) => [
		name,
		name === "profiles"
			? ["id"]
			: merge.columns.filter((key) => key.endsWith("profile_id")),
	]),
);

// Inspect and translate the exact same set of references. Text, raw data
// and numeric X IDs never participate in key substitution.
function selfReference(name: string, row: Row, replacement?: string) {
	let found = false;
	function visit(key: string) {
		if (row[key] !== SELF) return;
		found = true;
		if (replacement) row[key] = replacement;
	}
	for (const key of profileColumns.get(name) ?? []) visit(key);
	if (name === "ai_scores" && row.entity_kind === "profile") visit("entity_id");
	if (name === "fxtwitter_observations" && row.item_kind === "profile")
		visit("item_id");
	if (
		name === "profile_snapshots" &&
		translateSnapshotOrganization(row, SELF, replacement)
	)
		found = true;
	return found;
}

// Collected as the normal staging reader decodes each shard, in any order.
export class BackupSource {
	private accounts: Row[] = [];
	private usesSelf = false;
	private self: Row[] = [];

	observe(name: string, row: Row) {
		if (name === "accounts") this.accounts.push(row);
		if (name === "profiles" && row.id === SELF) this.self.push(row);
		this.usesSelf ||= selfReference(name, row);
	}

	prepare(db: Database, manifest: BackupManifest, repoPath: string) {
		if (!this.usesSelf && !manifest.selfUserId) return;
		if (
			!BACKUP_TABLE_CODECS.some(({ name }) =>
				db.prepare(`select 1 from ${name} limit 1`).get(),
			)
		) {
			rememberBackupOwner(db, manifest);
			return;
		}
		if (!this.usesSelf) return;
		function refuse(reason: string): never {
			throw new Error(
				`Cannot merge backup ${JSON.stringify(repoPath)} (${String(manifest.backupHash).slice(0, 12)}): ${reason}. Nothing was changed. Export again with a current version of Birdclaw that records the numeric X ID, keep the archives separate, or use --restore only on a disposable copy.`,
			);
		}
		const incoming = owner(manifest.selfUserId, this.accounts, this.self);
		const local = exportedSelfId(db);
		if (!incoming || !local)
			refuse(
				`the numeric X ID for profile_me is unknown or contradictory in the ${!incoming ? "backup" : "destination"}`,
			);
		if (incoming === local) return;

		const localAccounts = db.prepare("select * from accounts").all() as Row[];
		const accounts = new Map<string, Row>();
		const snapshots = new Map<string, string>();
		const all = [...localAccounts, ...this.accounts];
		const keys = new Set(all.map((a) => String(a.id)));
		const handles = new Set(all.map((a) => String(a.handle)));
		for (const account of this.accounts) {
			const key = String(account.id);
			const id = numeric(account.external_user_id);
			const collision = localAccounts.find((a) => a.id === key);
			if (collision && (!id || !numeric(collision.external_user_id)))
				refuse(
					`unproven account key ${JSON.stringify(key)} collides without a numeric X ID`,
				);
			const existing =
				id && localAccounts.find((a) => a.external_user_id === id);
			const target = existing
				? String(existing.id)
				: collision
					? available(keys, `account_x_${id}`)
					: key;
			const mapped: Row = {
				...account,
				id: target,
				is_default: existing ? existing.is_default : 0,
			};
			if (
				localAccounts.some(
					(a) => a.id !== target && a.handle === account.handle,
				)
			)
				mapped.handle = existing
					? existing.handle
					: available(handles, `@birdclaw_stale_${id ?? target}`);
			accounts.set(key, mapped);
			if (key !== target)
				for (const direction of ["followers", "following"])
					snapshots.set(
						`follow_snapshot_archive_${key}_${direction}`,
						`follow_snapshot_archive_${target}_${direction}`,
					);
		}
		const foreignSelf = `profile_user_${incoming}`;
		function translate(name: string, row: Row) {
			if (name === "accounts") return accounts.get(String(row.id))!;
			if (typeof row.account_id === "string")
				row.account_id = accounts.get(row.account_id)?.id ?? row.account_id;
			if (name === "follow_snapshots" && typeof row.id === "string")
				row.id = snapshots.get(row.id) ?? row.id;
			if (typeof row.snapshot_id === "string")
				row.snapshot_id = snapshots.get(row.snapshot_id) ?? row.snapshot_id;
			selfReference(name, row, foreignSelf);
			return row;
		}
		return { foreignSelf, translate };
	}
}

function available(used: Set<string>, base: string) {
	let key = base;
	for (let i = 2; used.has(key); i++) key = `${base}_${i}`;
	used.add(key);
	return key;
}
