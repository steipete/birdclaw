import { createHash } from "node:crypto";
import type { Database } from "./sqlite";
import { fetchProfileAffiliations } from "./profile-affiliations";
import type { ProfileSnapshot } from "./types";

function stableJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stableJson).join(",")}]`;
	}
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

export function profileSnapshotHash(value: unknown) {
	return createHash("sha1").update(stableJson(value)).digest("hex");
}

function parseJsonArray(value: unknown) {
	if (typeof value !== "string" || value.length === 0) {
		return [];
	}
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function toSnapshot(row: Record<string, unknown>): ProfileSnapshot {
	return {
		profileId: String(row.profile_id),
		snapshotHash: String(row.snapshot_hash),
		observedAt: String(row.observed_at),
		lastSeenAt: String(row.last_seen_at),
		source: String(row.source),
		handle: String(row.handle),
		displayName: String(row.display_name),
		bio: String(row.bio),
		location:
			typeof row.location === "string" && row.location.length > 0
				? row.location
				: null,
		url: typeof row.url === "string" && row.url.length > 0 ? row.url : null,
		verifiedType:
			typeof row.verified_type === "string" && row.verified_type.length > 0
				? row.verified_type
				: null,
		followersCount: Number(row.followers_count ?? 0),
		followingCount: Number(row.following_count ?? 0),
		affiliations: parseJsonArray(row.affiliations_json),
	};
}

// Alias-only history uses the epoch for unknown time. It must not move a
// real observation backwards when identical snapshots meet after rekeying.
export const mergedProfileObservation = `case
	when excluded.source = 'affiliation_merge' then profile_snapshots.observed_at
	when profile_snapshots.source = 'affiliation_merge' then excluded.observed_at
	else min(profile_snapshots.observed_at, excluded.observed_at) end`;

export function recordProfileSnapshot(
	db: Database,
	profileId: string,
	source = "x_profile",
	observedAt = new Date().toISOString(),
	incomingProfile?: Record<string, unknown>,
) {
	const profile =
		incomingProfile ??
		(db
			.prepare(
				`
      select id, handle, display_name, bio, location, url, verified_type,
        followers_count, following_count, raw_json
      from profiles
      where id = ?
      `,
			)
			.get(profileId) as Record<string, unknown> | undefined);
	if (!profile) {
		return null;
	}

	const affiliations =
		fetchProfileAffiliations(db, [profileId]).get(profileId) ?? [];
	const snapshot = {
		handle: String(profile.handle),
		displayName: String(profile.display_name),
		bio: String(profile.bio),
		location: profile.location ?? null,
		url: profile.url ?? null,
		verifiedType: profile.verified_type ?? null,
		followersCount: Number(profile.followers_count ?? 0),
		followingCount: Number(profile.following_count ?? 0),
		affiliations: affiliations.map((affiliation) => ({
			organizationProfileId: affiliation.organizationProfileId,
			organizationName: affiliation.organizationName ?? null,
			organizationHandle: affiliation.organizationHandle ?? null,
			url: affiliation.url ?? null,
			label: affiliation.label ?? null,
		})),
	};
	// An imported legacy state may differ only in raw fields such as a
	// pin. Keep its identity separate from the canonical live observation.
	const hash = profileSnapshotHash(
		incomingProfile ? { ...snapshot, raw: profile.raw_json } : snapshot,
	);

	db.prepare(
		`
    insert into profile_snapshots (
      profile_id, snapshot_hash, observed_at, last_seen_at, source, handle,
      display_name, bio, location, url, verified_type, followers_count,
      following_count, affiliations_json, raw_json
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(profile_id, snapshot_hash) do update set
      observed_at = ${mergedProfileObservation},
      last_seen_at = max(profile_snapshots.last_seen_at, excluded.last_seen_at),
      source = case when excluded.last_seen_at >= profile_snapshots.last_seen_at then excluded.source else profile_snapshots.source end,
      raw_json = case when excluded.last_seen_at >= profile_snapshots.last_seen_at then excluded.raw_json else profile_snapshots.raw_json end
    `,
	).run(
		profileId,
		hash,
		observedAt,
		observedAt,
		source,
		snapshot.handle,
		snapshot.displayName,
		snapshot.bio,
		snapshot.location,
		snapshot.url,
		snapshot.verifiedType,
		snapshot.followersCount,
		snapshot.followingCount,
		JSON.stringify(snapshot.affiliations),
		typeof profile.raw_json === "string" ? profile.raw_json : "{}",
	);

	return hash;
}

function rewriteSnapshotAffiliations(
	affiliations: unknown[],
	oldProfileId: string,
	newProfileId: string,
) {
	return affiliations.map((affiliation) => {
		if (
			!affiliation ||
			typeof affiliation !== "object" ||
			Array.isArray(affiliation)
		) {
			return affiliation;
		}
		const record = affiliation as Record<string, unknown>;
		return record.organizationProfileId === oldProfileId
			? { ...record, organizationProfileId: newProfileId }
			: affiliation;
	});
}

function snapshotPayload(
	row: Record<string, unknown>,
	affiliations: unknown[],
) {
	return {
		handle: String(row.handle),
		displayName: String(row.display_name),
		bio: String(row.bio),
		location: row.location ?? null,
		url: row.url ?? null,
		verifiedType: row.verified_type ?? null,
		followersCount: Number(row.followers_count ?? 0),
		followingCount: Number(row.following_count ?? 0),
		affiliations,
	};
}

function rekeyedSnapshotHash(
	row: Record<string, unknown>,
	previous: unknown[],
	next: unknown[],
	translatedSelf = false,
) {
	const raw = row.raw_json;
	const includesRaw =
		translatedSelf ||
		row.snapshot_hash ===
			profileSnapshotHash({ ...snapshotPayload(row, previous), raw });
	const payload = snapshotPayload(row, next);
	return profileSnapshotHash(includesRaw ? { ...payload, raw } : payload);
}

export function remapBackupSnapshot(
	row: Record<string, unknown>,
	resolveOrganization: (key: string) => string,
	preserveRaw: boolean,
) {
	let changed = preserveRaw;
	const previous = parseJsonArray(row.affiliations_json);
	const next = previous.map((item) => {
		if (
			!item ||
			typeof item !== "object" ||
			!("organizationProfileId" in item) ||
			typeof item.organizationProfileId !== "string"
		)
			return item;
		const key = resolveOrganization(item.organizationProfileId);
		if (key === item.organizationProfileId) return item;
		changed = true;
		return { ...item, organizationProfileId: key };
	});
	if (!changed) return;
	row.affiliations_json = JSON.stringify(next);
	row.snapshot_hash = rekeyedSnapshotHash(row, previous, next, true);
}

export function rekeyProfileSnapshots(
	db: Database,
	oldProfileId: string,
	newProfileId: string,
) {
	const rows = db.prepare("select * from profile_snapshots").all() as Array<
		Record<string, unknown>
	>;
	const changedRows: Array<{
		originalProfileId: string;
		originalHash: string;
		row: Record<string, unknown>;
	}> = [];
	for (const row of rows) {
		const affiliations = parseJsonArray(row.affiliations_json);
		const rewrittenAffiliations = rewriteSnapshotAffiliations(
			affiliations,
			oldProfileId,
			newProfileId,
		);
		const targetProfileId =
			row.profile_id === oldProfileId ? newProfileId : String(row.profile_id);
		const changed =
			targetProfileId !== row.profile_id ||
			stableJson(rewrittenAffiliations) !== stableJson(affiliations);
		if (!changed) continue;
		changedRows.push({
			originalProfileId: String(row.profile_id),
			originalHash: String(row.snapshot_hash),
			row: {
				...row,
				profile_id: targetProfileId,
				snapshot_hash: rekeyedSnapshotHash(
					row,
					affiliations,
					rewrittenAffiliations,
					oldProfileId === "profile_me",
				),
				affiliations_json: JSON.stringify(rewrittenAffiliations),
			},
		});
	}

	const deleteRow = db.prepare(
		"delete from profile_snapshots where profile_id = ? and snapshot_hash = ?",
	);
	for (const changed of changedRows) {
		deleteRow.run(changed.originalProfileId, changed.originalHash);
	}
	const insert = db.prepare(`
		insert into profile_snapshots (
			profile_id, snapshot_hash, observed_at, last_seen_at, source, handle,
			display_name, bio, location, url, verified_type, followers_count,
			following_count, affiliations_json, raw_json
		) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		on conflict(profile_id, snapshot_hash) do update set
			observed_at = ${mergedProfileObservation},
			last_seen_at = max(profile_snapshots.last_seen_at, excluded.last_seen_at),
			source = case
				when excluded.last_seen_at > profile_snapshots.last_seen_at
					or (excluded.last_seen_at = profile_snapshots.last_seen_at
						and (excluded.source || char(0) || excluded.raw_json) >
							(profile_snapshots.source || char(0) || profile_snapshots.raw_json))
				then excluded.source else profile_snapshots.source end,
			raw_json = case
				when excluded.last_seen_at > profile_snapshots.last_seen_at
					or (excluded.last_seen_at = profile_snapshots.last_seen_at
						and (excluded.source || char(0) || excluded.raw_json) >
							(profile_snapshots.source || char(0) || profile_snapshots.raw_json))
				then excluded.raw_json else profile_snapshots.raw_json end
	`);
	for (const changed of changedRows) {
		const row = changed.row;
		insert.run(
			row.profile_id,
			row.snapshot_hash,
			row.observed_at,
			row.last_seen_at,
			row.source,
			row.handle,
			row.display_name,
			row.bio,
			row.location,
			row.url,
			row.verified_type,
			row.followers_count,
			row.following_count,
			row.affiliations_json,
			row.raw_json,
		);
	}
	return changedRows.length;
}

export function fetchProfileSnapshots(
	db: Database,
	profileIds: string[],
	limitPerProfile = 5,
) {
	if (profileIds.length === 0 || !(limitPerProfile > 0)) {
		return new Map<string, ProfileSnapshot[]>();
	}
	const placeholders = profileIds.map(() => "?").join(",");
	const columns = `profile_id, snapshot_hash, observed_at, last_seen_at, source,
    handle, display_name, bio, location, url, verified_type,
    followers_count, following_count, affiliations_json`;
	const singleProfile =
		profileIds.length === 1 && Number.isFinite(limitPerProfile);
	const rows = db
		.prepare(
			singleProfile
				? `select ${columns} from profile_snapshots where profile_id = ?
           order by last_seen_at desc, snapshot_hash limit ?`
				: `
      select * from (
        select ${columns},
          row_number() over (
            partition by profile_id order by last_seen_at desc, snapshot_hash
          ) as position
        from profile_snapshots
        where profile_id in (${placeholders})
      ) where position <= ?
      order by profile_id, position
      `,
		)
		.all(...profileIds, Math.ceil(limitPerProfile)) as Array<
		Record<string, unknown>
	>;
	const result = new Map<string, ProfileSnapshot[]>();
	for (const row of rows) {
		const snapshot = toSnapshot(row);
		const existing = result.get(snapshot.profileId) ?? [];
		existing.push(snapshot);
		result.set(snapshot.profileId, existing);
	}
	return result;
}
