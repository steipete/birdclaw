import { parseJsonObject } from "./json-codec";
import { createHash } from "node:crypto";
import type { Database } from "./sqlite";
import { syncIdentitySearchIndexForProfileIds } from "./identity-search-index";
import { syncProfileBioEntitiesForProfileId } from "./profile-bio-entities";
import {
	recordProfileSnapshot,
	rekeyProfileSnapshots,
} from "./profile-history";
import { profileHandleKey } from "./profile-row";
import {
	matchBackupHandles,
	recordPaddedLocalHandle,
	type BackupHandoff,
} from "./backup-handle-handoffs";

type ProfileRow = {
	id: string;
	handle: string;
	display_name: string;
	bio: string;
	followers_count: number;
	following_count: number;
	public_metrics_json: string;
	avatar_hue: number;
	avatar_url: string | null;
	location: string | null;
	url: string | null;
	verified_type: string | null;
	entities_json: string;
	raw_json: string;
	created_at: string;
};

type ProfileIdentityCollision = Pick<ProfileRow, "id" | "handle" | "raw_json">;

type PortableProfileValue =
	| null
	| boolean
	| number
	| string
	| PortableProfileValue[]
	| { [key: string]: PortableProfileValue };
type PortableProfileRow = Record<string, PortableProfileValue>;

interface SelectedAccountIdentity {
	accountId: string;
	username: string;
	externalUserId?: string;
	isDefault: boolean;
}

export interface BackupLegacyProfileMergePlan {
	profileId: string;
	incomingProfileRow: PortableProfileRow;
	incomingHandle: string;
	incomingRawJson: string;
	existingRawJson?: string;
	incomingLastSeenAt: string | null;
	selectedAccount?: SelectedAccountIdentity;
	canonicalProfileId?: string;
	externalUserId?: string;
}

const PROFILE_MUTABLE_COLUMNS = [
	"handle",
	"display_name",
	"bio",
	"followers_count",
	"following_count",
	"public_metrics_json",
	"avatar_hue",
	"avatar_url",
	"location",
	"url",
	"verified_type",
	"entities_json",
	"raw_json",
] as const satisfies readonly (keyof ProfileRow)[];

let observeProfileIdentityCandidateCountForTests:
	| ((count: number) => void)
	| undefined;

export type ProfileRawIdentityEvidence =
	| { kind: "none" }
	| { kind: "consistent"; externalUserId: string }
	| { kind: "contradictory" };

export function getProfileRawIdentityEvidence(
	rawJson: unknown,
): ProfileRawIdentityEvidence {
	const raw = parseJsonObject(rawJson);
	if (!raw) return { kind: "none" };
	const legacy =
		raw.legacy && typeof raw.legacy === "object"
			? (raw.legacy as Record<string, unknown>)
			: null;
	const values = [raw.id, raw.id_str, raw.rest_id, legacy?.id_str]
		.map((value) => {
			if (typeof value === "string" && /^[0-9]+$/.test(value)) {
				return BigInt(value).toString();
			}
			if (
				typeof value === "number" &&
				Number.isSafeInteger(value) &&
				value >= 0
			) {
				return String(value);
			}
			return null;
		})
		.filter((value): value is string => value !== null);
	if (values.length === 0) return { kind: "none" };
	return values.every((value) => value === values[0])
		? { kind: "consistent", externalUserId: values[0]! }
		: { kind: "contradictory" };
}

function provenExternalUserId(rawJson: unknown) {
	const evidence = getProfileRawIdentityEvidence(rawJson);
	return evidence.kind === "consistent" ? evidence.externalUserId : null;
}

function identityConflictIds(rawJson: unknown) {
	const raw = parseJsonObject(rawJson);
	const value = raw?.birdclaw_identity_conflicts;
	return Array.isArray(value)
		? value.filter(
				(item): item is string =>
					typeof item === "string" && /^[0-9]+$/.test(item),
			)
		: [];
}

export function profileIdentityHasConflict(
	rawJson: unknown,
	externalUserId: string,
) {
	return identityConflictIds(rawJson).includes(externalUserId);
}

export function getProvenSelectedAccountLegacyProfileIds(
	db: Database,
	account: SelectedAccountIdentity,
	incomingExternalUserId: string,
) {
	const proven = new Set<string>();
	if (
		account.externalUserId !== incomingExternalUserId ||
		!/^[0-9]+$/u.test(incomingExternalUserId)
	) {
		return proven;
	}
	const rows = db
		.prepare(
			`select id, raw_json from profiles
			 where lower(handle) = lower(?)
			    or (? = 1 and id = 'profile_me')
			 order by case when id = 'profile_me' then 0 else 1 end, id`,
		)
		.all(account.username, account.isDefault ? 1 : 0) as Array<{
		id: string;
		raw_json: string;
	}>;
	for (const row of rows) {
		const canonicalId = canonicalExternalUserId(row.id);
		if (canonicalId) continue;
		const evidence = getProfileRawIdentityEvidence(row.raw_json);
		if (
			evidence.kind === "contradictory" ||
			(evidence.kind === "consistent" &&
				evidence.externalUserId !== incomingExternalUserId) ||
			profileIdentityHasConflict(row.raw_json, incomingExternalUserId)
		) {
			continue;
		}
		proven.add(row.id);
	}
	return proven;
}

function rawJsonWithIdentityConflicts(
	rawJson: string,
	externalUserIds: Iterable<string>,
) {
	const raw = parseJsonObject(rawJson) ?? {};
	const conflicts = new Set([
		...identityConflictIds(rawJson),
		...externalUserIds,
	]);
	if (conflicts.size === 0) return rawJson;
	raw.birdclaw_identity_conflicts = [...conflicts].sort();
	return JSON.stringify(raw);
}

export function markProfileIdentityConflict(
	db: Database,
	profileId: string,
	externalUserId: string,
) {
	const row = db
		.prepare("select raw_json from profiles where id = ?")
		.get(profileId) as { raw_json: string } | undefined;
	if (!row) return false;
	db.prepare("update profiles set raw_json = ? where id = ?").run(
		rawJsonWithIdentityConflicts(row.raw_json, [externalUserId]),
		profileId,
	);
	return true;
}

function canonicalExternalUserId(profileId: string) {
	return /^profile_user_([0-9]+)$/.exec(profileId)?.[1] ?? null;
}

function meaningfulJson(value: string) {
	return !["", "{}", "[]", "null"].includes(value.trim());
}

function meaningfulProfileRaw(value: string) {
	const raw = parseJsonObject(value);
	if (!raw) return false;
	const copy = { ...raw };
	for (const key of ["id", "id_str", "rest_id", "username"]) delete copy[key];
	if (copy.legacy && typeof copy.legacy === "object") {
		const legacy = { ...(copy.legacy as Record<string, unknown>) };
		delete legacy.id_str;
		if (Object.keys(legacy).length === 0) delete copy.legacy;
		else copy.legacy = legacy;
	}
	return Object.keys(copy).length > 0;
}

function isReservedPlaceholderHandle(handle: string, externalUserId: string) {
	return (
		handle.startsWith("birdclaw_stub_") ||
		handle === `user_${externalUserId}` ||
		handle === `id${externalUserId}`
	);
}

function isReservedBackupMergeHandle(handle: string, externalUserId: string) {
	return (
		isReservedPlaceholderHandle(handle, externalUserId) ||
		handle.startsWith("birdclaw_stale_")
	);
}

function normalizeProfileSnapshotState(row: Record<string, unknown>) {
	return {
		handle: String(row.handle ?? ""),
		displayName: String(row.display_name ?? ""),
		bio: String(row.bio ?? ""),
		location: row.location ?? null,
		url: row.url ?? null,
		verifiedType: row.verified_type ?? null,
		followersCount: Number(row.followers_count ?? 0),
		followingCount: Number(row.following_count ?? 0),
	};
}

function profileSnapshotStateKey(row: Record<string, unknown>) {
	return JSON.stringify(normalizeProfileSnapshotState(row));
}

// ISO timestamps with different offsets or fractional precision do not
// sort chronologically as text. Keep unknown legacy formats on the old path.
function observationTime(value: string, handoff?: BackupHandoff) {
	if (!handoff) return value;
	const time = Date.parse(value);
	if (Number.isFinite(time)) return new Date(time).toISOString();
	throw handoff.error;
}

function liveProfileStateLastSeenAt(
	db: Database,
	profileId: string,
	row: Record<string, unknown>,
	handoff?: BackupHandoff,
) {
	const state = normalizeProfileSnapshotState(row);
	const columns = handoff
		? "last_seen_at,raw_json"
		: "max(last_seen_at) as last_seen_at";
	const matches = db
		.prepare(
			`select ${columns}
			 from profile_snapshots
			 where profile_id = ?
			   and source <> 'affiliation_merge'
			   and handle = ?
			   and display_name = ?
			   and bio = ?
			   and location is ?
			   and url is ?
			   and verified_type is ?
			   and followers_count = ?
			   and following_count = ?`,
		)
		.iterate(
			profileId,
			state.handle,
			state.displayName,
			state.bio,
			state.location,
			state.url,
			state.verifiedType,
			state.followersCount,
			state.followingCount,
		) as Iterable<{ last_seen_at: string | null; raw_json: string }>;
	const user = canonicalExternalUserId(profileId);
	let latest: string | null = null;
	for (const match of matches) {
		if (match.last_seen_at === null) continue;
		if (
			handoff &&
			user &&
			profileRawIdentityVetoesExternalUserId(match.raw_json, user)
		)
			throw handoff.error;
		const seen = observationTime(match.last_seen_at, handoff);
		if (!latest || seen > latest) latest = seen;
	}
	return latest;
}

function indexImportedProfileSnapshotRecency(
	scratch: Database,
	rows: Iterable<Record<string, unknown>>,
	handoff?: BackupHandoff,
) {
	const collision = handoff?.error;
	if (collision)
		scratch.exec(
			"create table alias_history (profile text, raw text); create index alias_profile on alias_history(profile)",
		);
	scratch.exec(
		"create table recency (profile text, state text, seen text, primary key(profile,state)) without rowid",
	);
	const put = scratch.prepare(`insert into recency values(?,?,?)
		on conflict do update set seen=max(seen,excluded.seen)`);
	for (const row of rows) {
		if (collision && typeof row.profile_id === "string") {
			const user = canonicalExternalUserId(row.profile_id);
			if (
				user &&
				profileRawIdentityVetoesExternalUserId(String(row.raw_json), user)
			)
				throw collision;
			if (!user)
				scratch
					.prepare("insert into alias_history values(?,?)")
					.run(row.profile_id, row.raw_json ?? "{}");
		}
		if (
			row.source !== "affiliation_merge" &&
			typeof row.profile_id === "string" &&
			typeof row.last_seen_at === "string"
		)
			put.run(
				row.profile_id,
				profileSnapshotStateKey(row),
				observationTime(row.last_seen_at, handoff),
			);
	}
	const lookup = scratch.prepare(
		"select seen from recency where profile=? and state=?",
	);
	return (profileId: string, row: PortableProfileRow) =>
		(
			lookup.get(profileId, profileSnapshotStateKey(row)) as
				| { seen: string }
				| undefined
		)?.seen;
}

function currentProfileRow(db: Database, profileId: string) {
	return db.prepare("select * from profiles where id = ?").get(profileId) as
		| ProfileRow
		| undefined;
}

// Keeps idx_profiles_handle_lower while matching '@handle' and exact padded handles.
export const HANDLE_COLLISION_WHERE_SQL =
	"lower(handle) in (?, '@' || ?, lower(?)) and id <> ?";

function canReassignBackupProfileHandle(
	db: Database,
	incomingLastSeenAt: string | null | undefined,
	collision: ProfileIdentityCollision,
	handoff?: BackupHandoff,
) {
	const current = currentProfileRow(db, collision.id);
	const lastSeenAt = current
		? liveProfileStateLastSeenAt(db, collision.id, current, handoff)
		: null;
	return Boolean(
		incomingLastSeenAt && (!lastSeenAt || incomingLastSeenAt > lastSeenAt),
	);
}

function backupProfileDefaults(row: PortableProfileRow) {
	return {
		...row,
		following_count: row.following_count ?? 0,
		public_metrics_json: row.public_metrics_json ?? "{}",
		entities_json: row.entities_json ?? "{}",
		raw_json: row.raw_json ?? "{}",
	};
}

function preserveCurrentProfileState(
	incoming: PortableProfileRow,
	current: ProfileRow,
): PortableProfileRow {
	const preserved = { ...incoming };
	for (const column of PROFILE_MUTABLE_COLUMNS) {
		preserved[column] = current[column];
	}
	return preserved;
}

function createHandoffUnavailableHandleKeys(
	db: Database,
	scratch: Database,
	paddedReady: boolean,
) {
	let hasPadded = paddedReady;
	return {
		has(handle: string, excludeId?: string) {
			if (
				excludeId
					? scratch
							.prepare(
								"select 1 from owners where handle=? and id<>? union all select 1 from reserved where handle=? limit 1",
							)
							.get(handle, excludeId, handle)
					: scratch
							.prepare(
								"select 1 from owners where handle=? union all select 1 from reserved where handle=? limit 1",
							)
							.get(handle, handle)
			)
				return true;
			if (!hasPadded) {
				scratch.exec(
					"create table if not exists padded_local_handles(handle text, raw text, id text)",
				);
				const putPadded = scratch.prepare(
					"insert into padded_local_handles values(?,?,?)",
				);
				for (const row of db
					.prepare("select id,handle from profiles")
					.iterate() as Iterable<Pick<ProfileRow, "id" | "handle">>)
					recordPaddedLocalHandle(putPadded, row.id, row.handle);
				hasPadded = true;
			}
			const paddedRows = (
				excludeId
					? scratch
							.prepare(
								"select id, raw from padded_local_handles where handle=? and id<>?",
							)
							.all(handle, excludeId)
					: scratch
							.prepare(
								"select id, raw from padded_local_handles where handle=?",
							)
							.all(handle)
			) as Array<{ id: string; raw: string }>;
			return paddedRows.some(
				(padded) => currentProfileRow(db, padded.id)?.handle === padded.raw,
			);
		},
		add(handle: string) {
			scratch.prepare("insert or ignore into reserved values(?)").run(handle);
		},
	};
}

export function reconcileBackupProfileRows({
	db,
	scratch,
	profileRows,
	profileSnapshotRows,
	handoff,
	foreignSelf,
	selectedAccount,
}: {
	db: Database;
	scratch: Database;
	profileRows: () => Iterable<PortableProfileRow>;
	profileSnapshotRows: Iterable<PortableProfileRow>;
	handoff?: BackupHandoff;
	foreignSelf?: string;
	selectedAccount?: SelectedAccountIdentity;
}) {
	const collision = handoff?.error;
	const importedLastSeen = indexImportedProfileSnapshotRecency(
		scratch,
		profileSnapshotRows,
		handoff,
	);
	// Resolve against all incoming owners and the pre-insert database before
	// inserting any reconciled rows. Finalize aliases only after all references.
	scratch.exec(`
		create table owners(handle text, id text, primary key(handle,id)) without rowid;
		create index owners_by_id on owners(id);
		create table reserved(handle text primary key);
		create table prepared_profiles(payload text);
		create table legacy_plans(payload text);
	`);
	const owner = scratch.prepare("insert or ignore into owners values (?,?)");
	for (const row of profileRows()) {
		if (typeof row.handle === "string" && typeof row.id === "string")
			owner.run(profileHandleKey(row.handle), row.id);
	}
	if (handoff && !handoff.retry) {
		// Match the retry's handle normalization (including @ and whitespace)
		// against the complete destination before alias discovery can change it.
		scratch.exec(`
			create table blocked(id text primary key) without rowid;
			create table padded_local_handles(handle text, raw text, id text);
		`);
		const block = scratch.prepare(
			"insert or ignore into blocked select id from owners where handle=? and id<>?",
		);
		const putPadded = scratch.prepare(
			"insert into padded_local_handles values(?,?,?)",
		);
		for (const row of db
			.prepare("select id,handle from profiles")
			.iterate() as Iterable<Pick<ProfileRow, "id" | "handle">>)
			block.run(recordPaddedLocalHandle(putPadded, row.id, row.handle), row.id);
	}
	const unavailableHandleKeys = createHandoffUnavailableHandleKeys(
		db,
		scratch,
		Boolean(handoff),
	);
	if (handoff?.retry) {
		matchBackupHandles({
			db,
			scratch,
			rows: profileRows(),
			collision: handoff.error,
			rank(id, row, incoming) {
				const user = canonicalExternalUserId(id);
				if (!user) return;
				if (profileRawIdentityVetoesExternalUserId(String(row.raw_json), user))
					throw handoff.error;
				if (incoming) return importedLastSeen(id, row) ?? "";
				// As in normal reconciliation, a local undated placeholder
				// yields even to an undated incoming alternative.
				return (
					liveProfileStateLastSeenAt(db, id, row, handoff) ??
					(isReservedBackupMergeHandle(String(row.handle), user) ? null : "")
				);
			},
			reserve(id, kind) {
				const handle = allocateReservedProfileHandle(
					db,
					id,
					kind,
					unavailableHandleKeys,
				);
				unavailableHandleKeys.add(handle);
				return handle;
			},
		});
	}
	const savePlan = (plan: BackupLegacyProfileMergePlan) =>
		scratch
			.prepare("insert into legacy_plans values(?)")
			.run(JSON.stringify(plan));
	function prepare(input: PortableProfileRow) {
		const incoming = { ...input };
		const profileId = typeof incoming.id === "string" ? incoming.id : "";
		const incomingHandle =
			typeof incoming.handle === "string" ? incoming.handle : "";
		const canonicalUserId = canonicalExternalUserId(profileId);
		if (handoff?.retry && canonicalUserId) {
			const match = scratch
				.prepare("select payload, contested from matched where id=?")
				.get(profileId) as { payload: string; contested: number } | undefined;
			if (!match) throw handoff.error;
			if (match.contested) {
				const state = JSON.parse(match.payload) as PortableProfileRow;
				return { ...state, created_at: incoming.created_at };
			}
		}
		if (!canonicalUserId && incomingHandle) {
			const existingLegacyProfile = currentProfileRow(db, profileId);
			const incomingRawJson =
				typeof incoming.raw_json === "string" ? incoming.raw_json : "{}";
			const externalUserId =
				profileId === "profile_me"
					? selectedAccount?.externalUserId
					: provenExternalUserId(incomingRawJson);
			if (
				handoff &&
				existingLegacyProfile &&
				profileId !== "profile_me" &&
				(!handoff.retry || existingLegacyProfile.handle === incomingHandle) &&
				getProfileRawIdentityEvidence(incomingRawJson).kind === "none" &&
				getProfileRawIdentityEvidence(existingLegacyProfile.raw_json).kind ===
					"none"
			) {
				// Archives can share an unproven contact such as profile_unknown.
				// Keep the local row without inferring a numeric ID or moving posts.
				return preserveCurrentProfileState(incoming, existingLegacyProfile);
			}
			if (existingLegacyProfile) {
				// Unproven imports must not erase prior identity evidence or vetoes.
				const rawJson =
					getProfileRawIdentityEvidence(incomingRawJson).kind === "none" &&
					getProfileRawIdentityEvidence(existingLegacyProfile.raw_json).kind !==
						"none"
						? existingLegacyProfile.raw_json
						: incomingRawJson;
				const conflicts = new Set(
					identityConflictIds(existingLegacyProfile.raw_json),
				);
				if (
					externalUserId &&
					profileRawIdentityVetoesExternalUserId(
						existingLegacyProfile.raw_json,
						externalUserId,
					)
				)
					conflicts.add(externalUserId);
				incoming["raw_json"] = rawJsonWithIdentityConflicts(rawJson, [
					...identityConflictIds(incomingRawJson),
					...conflicts,
				]);
			}
			if (
				collision &&
				(getProfileRawIdentityEvidence(incomingRawJson).kind ===
					"contradictory" ||
					(existingLegacyProfile &&
						profileId !== "profile_me" &&
						(!externalUserId ||
							provenExternalUserId(existingLegacyProfile.raw_json) !==
								externalUserId)))
			)
				throw collision;
			const canonicalProfileId = externalUserId
				? `profile_user_${externalUserId}`
				: undefined;
			const canonicalProfileExists = Boolean(
				profileId === "profile_me" &&
				canonicalProfileId &&
				(scratch
					.prepare("select 1 from owners where id=?")
					.get(canonicalProfileId) ||
					db
						.prepare("select 1 from profiles where id = ?")
						.get(canonicalProfileId)),
			);
			const canProveSelectedAccount = Boolean(
				profileId === "profile_me" &&
				selectedAccount?.isDefault &&
				externalUserId &&
				/^[0-9]+$/u.test(externalUserId) &&
				canonicalProfileExists &&
				profileHandleKey(selectedAccount.username) ===
					profileHandleKey(incomingHandle),
			);
			const incomingLastSeenAt = importedLastSeen(profileId, incoming) ?? null;
			if (
				collision &&
				externalUserId &&
				canonicalProfileId &&
				(canProveSelectedAccount || profileId !== "profile_me")
			) {
				// A legacy key can cover two histories. Refuse to rekey local
				// references if the incoming observation cannot supersede it.
				const prior =
					existingLegacyProfile &&
					liveProfileStateLastSeenAt(
						db,
						profileId,
						existingLegacyProfile,
						handoff,
					);
				if (
					!incomingLastSeenAt ||
					(existingLegacyProfile && (!prior || prior >= incomingLastSeenAt)) ||
					profileRawIdentityVetoesExternalUserId(
						incomingRawJson,
						externalUserId,
					) ||
					profileRawIdentityVetoesExternalUserId(
						existingLegacyProfile?.raw_json ?? "{}",
						externalUserId,
					) ||
					profileRawIdentityVetoesExternalUserId(
						currentProfileRow(db, canonicalProfileId)?.raw_json ?? "{}",
						externalUserId,
					) ||
					(handoff?.retry &&
						scratch
							.prepare("select 1 from matched where id=?")
							.get(canonicalProfileId)) ||
					// A second alias must not create a canonical target that
					// would make profile_me newly foldable only on replay.
					(profileId !== "profile_me" &&
						selectedAccount?.externalUserId === externalUserId &&
						scratch.prepare("select 1 from owners where id='profile_me'").get())
				)
					throw collision;
				if (handoff?.retry) {
					// Displacing a numeric profile already placed in `matched` makes
					// replay resolve to its older backup handle instead of the stale one.
					const holder = scratch
						.prepare(
							"select id, contested from matched where handle=? and id<>?",
						)
						.get(profileHandleKey(incomingHandle), canonicalProfileId) as
						| { id: string; contested: number }
						| undefined;
					if (holder) {
						const holderRow = currentProfileRow(db, holder.id);
						const holderSeen =
							holderRow &&
							liveProfileStateLastSeenAt(db, holder.id, holderRow, handoff);
						if (
							holder.contested ||
							!holderSeen ||
							incomingLastSeenAt > holderSeen
						)
							throw collision;
					}
				}
				for (const history of [
					db
						.prepare(
							"select raw_json as raw from profile_snapshots where profile_id in (?,?)",
						)
						.iterate(profileId, canonicalProfileId),
					scratch
						.prepare("select raw from alias_history where profile=?")
						.iterate(profileId),
				]) {
					for (const { raw } of history as Iterable<{ raw: string }>) {
						if (profileRawIdentityVetoesExternalUserId(raw, externalUserId))
							throw collision;
					}
				}
				checkAliasReferences(
					db,
					profileId,
					canonicalProfileId,
					externalUserId,
					collision,
				);
			}
			savePlan({
				profileId,
				incomingProfileRow: backupProfileDefaults(incoming),
				incomingHandle,
				incomingRawJson,
				...(existingLegacyProfile
					? { existingRawJson: existingLegacyProfile.raw_json }
					: {}),
				incomingLastSeenAt,
				...((canProveSelectedAccount || profileId !== "profile_me") &&
				externalUserId &&
				canonicalProfileId
					? {
							...(canProveSelectedAccount ? { selectedAccount } : {}),
							externalUserId,
							canonicalProfileId,
						}
					: {}),
			});

			const incomingHandleKey = profileHandleKey(incomingHandle);
			const handleCollision = Boolean(
				scratch
					.prepare("select 1 from owners where handle=? and id<>?")
					.get(incomingHandleKey, profileId) ||
				db
					.prepare(`select 1 from profiles where ${HANDLE_COLLISION_WHERE_SQL}`)
					.get(
						incomingHandleKey,
						incomingHandleKey,
						incomingHandle,
						profileId,
					) ||
				(handoff &&
					(handoff.retry
						? scratch
								.prepare(
									"select 1 from padded_local_handles where handle=? and id<>?",
								)
								.get(incomingHandleKey, profileId)
						: scratch
								.prepare("select 1 from blocked where id=?")
								.get(profileId))),
			);
			if (handleCollision) {
				incoming["handle"] = allocateReservedProfileHandle(
					db,
					profileId,
					"stale",
					unavailableHandleKeys,
				);
			}
			unavailableHandleKeys.add(profileHandleKey(String(incoming["handle"])));
			return incoming;
		}

		const externalUserId = canonicalUserId;
		if (!externalUserId || !incomingHandle) return incoming;

		const current = currentProfileRow(db, profileId);
		if (
			handoff &&
			(profileRawIdentityVetoesExternalUserId(
				String(incoming.raw_json),
				externalUserId,
			) ||
				(current &&
					profileRawIdentityVetoesExternalUserId(
						current.raw_json,
						externalUserId,
					)))
		)
			throw handoff.error;
		const incomingLastSeenAt = importedLastSeen(profileId, incoming);
		const currentLastSeenAt = current
			? liveProfileStateLastSeenAt(db, profileId, current, handoff)
			: null;
		// This generation was already applied. A different import may have
		// combined newer fields with older counts, leaving no exact snapshot
		// for the live row. Only restore missing profiles on a receipt replay.
		if (handoff && !handoff.retry && current)
			return preserveCurrentProfileState(incoming, current);
		// A reserved handle can still carry a dated, authoritative profile state.
		const currentIsPlaceholder = Boolean(
			current &&
			!currentLastSeenAt &&
			isReservedBackupMergeHandle(current.handle, externalUserId),
		);
		const incomingIsNewer = Boolean(
			!current ||
			currentIsPlaceholder ||
			(incomingLastSeenAt &&
				(!currentLastSeenAt || incomingLastSeenAt > currentLastSeenAt)),
		);
		if (!incomingIsNewer && current) {
			return preserveCurrentProfileState(incoming, current);
		}

		// Replaying the same rejected claim cannot take a different owner's
		// handle, even if the snapshot upsert retained a different date format.
		if (handoff && !handoff.retry) {
			if (scratch.prepare("select 1 from blocked where id=?").get(profileId)) {
				const handle = allocateReservedProfileHandle(
					db,
					profileId,
					"stub",
					unavailableHandleKeys,
				);
				unavailableHandleKeys.add(handle);
				incoming["handle"] = handle;
				incoming["raw_json"] = repairRawIdentity(
					String(incoming.raw_json),
					externalUserId,
					handle,
				);
				return incoming;
			}
		}

		const reconciliation = reconcileCanonicalXProfileIdentity({
			db,
			foreignSelf,
			// During a handoff retry or replay, never silently fold local legacy
			// aliases or overwrite stored external IDs on uncontested numeric profiles.
			discoverLegacyProfiles: !handoff && profileId !== foreignSelf,
			normalizeExternalIds: !handoff,
			preserveObservationDates: Boolean(handoff),
			externalUserId,
			canonicalProfileId: profileId,
			incomingHandle,
			unavailableHandleKeys,
			canReassignHandleCollision: (collision) =>
				canReassignBackupProfileHandle(
					db,
					incomingLastSeenAt,
					collision,
					handoff,
				),
		});
		const handle =
			reconciliation.blockedHandleProfileIds.length === 0
				? incomingHandle
				: (current?.handle ??
					allocateReservedProfileHandle(
						db,
						profileId,
						"stub",
						unavailableHandleKeys,
					));
		if (reconciliation.blockedHandleProfileIds.length > 0 && !current)
			unavailableHandleKeys.add(handle);
		incoming["handle"] = handle;
		incoming["raw_json"] = repairRawIdentity(
			typeof incoming.raw_json === "string" ? incoming.raw_json : "{}",
			externalUserId,
			handle,
		);
		return incoming;
	}
	const insert = scratch.prepare("insert into prepared_profiles values(?)");
	for (const row of profileRows()) insert.run(JSON.stringify(prepare(row)));
	function* read<T>(sql: string) {
		for (const { payload } of scratch.prepare(sql).iterate() as Iterable<{
			payload: string;
		}>)
			yield JSON.parse(payload) as T;
	}
	return {
		rows: read<PortableProfileRow>(
			"select payload from prepared_profiles order by rowid",
		),
		legacyProfileMergePlans: read<BackupLegacyProfileMergePlan>(
			"select payload from legacy_plans order by rowid",
		),
	};
}

export function finalizeBackupProfileRows({
	db,
	legacyProfileMergePlans,
	foreignSelf,
	handoff,
}: {
	db: Database;
	handoff?: BackupHandoff;
	foreignSelf?: string;
	legacyProfileMergePlans: Iterable<BackupLegacyProfileMergePlan>;
}) {
	const unavailableHandleKeys = handoff
		? createHandoffUnavailableHandleKeys(db, handoff.scratch, true)
		: undefined;
	for (const plan of legacyProfileMergePlans) {
		const { selectedAccount, externalUserId, canonicalProfileId, profileId } =
			plan;
		const proven = Boolean(
			externalUserId &&
			canonicalProfileId &&
			!profileRawIdentityVetoesExternalUserId(
				plan.incomingRawJson,
				externalUserId,
			) &&
			(!plan.existingRawJson ||
				!profileRawIdentityVetoesExternalUserId(
					plan.existingRawJson,
					externalUserId,
				)) &&
			(selectedAccount
				? getProvenSelectedAccountLegacyProfileIds(
						db,
						selectedAccount,
						externalUserId,
					).has(profileId)
				: profileId !== "profile_me" &&
					provenExternalUserId(plan.incomingRawJson) === externalUserId),
		);
		if (!proven || !externalUserId || !canonicalProfileId) {
			if (db.prepare("select 1 from profiles where id = ?").get(profileId)) {
				syncIdentitySearchIndexForProfileIds(db, [profileId]);
			}
			continue;
		}

		if (handoff)
			checkAliasReferences(
				db,
				profileId,
				canonicalProfileId,
				externalUserId,
				handoff.error,
			);
		const current = currentProfileRow(db, canonicalProfileId);
		const currentLastSeenAt = current
			? liveProfileStateLastSeenAt(db, canonicalProfileId, current, handoff)
			: null;
		const preserveCanonicalMutableState = Boolean(
			current &&
			(!isReservedBackupMergeHandle(current.handle, externalUserId) ||
				currentLastSeenAt) &&
			((handoff && !handoff.retry) ||
				!plan.incomingLastSeenAt ||
				(currentLastSeenAt && plan.incomingLastSeenAt <= currentLastSeenAt)),
		);
		const incomingHandle =
			preserveCanonicalMutableState && current
				? current.handle
				: (selectedAccount?.username ?? plan.incomingHandle);
		const incomingHandleKey = profileHandleKey(incomingHandle);
		if (handoff && (handoff.retry || !preserveCanonicalMutableState)) {
			const paddedCollisions = handoff.scratch
				.prepare(
					`select id, raw from padded_local_handles
					 where handle=? and id<>?
					 and lower(raw) not in (?, '@' || ?, lower(?))`,
				)
				.iterate(
					incomingHandleKey,
					canonicalProfileId,
					incomingHandleKey,
					incomingHandleKey,
					incomingHandle,
				) as Iterable<{ id: string; raw: string }>;
			for (const padded of paddedCollisions) {
				if (currentProfileRow(db, padded.id)?.handle === padded.raw)
					throw handoff.error;
			}
		}
		// Each imported alias needs its own recency and identity-veto decision.
		const reconciliation = reconcileCanonicalXProfileIdentity({
			db,
			externalUserId,
			canonicalProfileId,
			discoverLegacyProfiles: false,
			foreignSelf,
			skipCanonicalSnapshot: true,
			preserveObservationDates: Boolean(handoff),
			unavailableHandleKeys,
			canReassignHandleCollision: (collision) =>
				canReassignBackupProfileHandle(
					db,
					plan.incomingLastSeenAt,
					collision,
					handoff,
				),
			incomingHandle,
			provenLegacyProfileIds: new Set([profileId]),
			preserveCanonicalMutableStateForLegacyProfileIds:
				preserveCanonicalMutableState ? new Set([profileId]) : undefined,
			skipIdentityMergeSnapshotForLegacyProfileIds: plan.incomingLastSeenAt
				? new Set([profileId])
				: undefined,
		});
		const canonical = currentProfileRow(db, canonicalProfileId);
		const newerIncomingState =
			plan.incomingLastSeenAt && !preserveCanonicalMutableState
				? plan.incomingProfileRow
				: undefined;
		if (
			canonical &&
			(newerIncomingState ||
				(reconciliation.blockedHandleProfileIds.length === 0 &&
					canonical.handle !== incomingHandle))
		) {
			const handle =
				reconciliation.blockedHandleProfileIds.length === 0
					? incomingHandle
					: canonical.handle;
			const state = { ...canonical, ...newerIncomingState, handle };
			state.raw_json = repairRawIdentity(
				state.raw_json,
				externalUserId,
				handle,
			);
			writeProfileState(db, canonicalProfileId, state);
			syncProfileBioEntitiesForProfileId(db, canonicalProfileId, {
				preserveLastSeen: Boolean(handoff),
			});
			if (
				newerIncomingState &&
				plan.incomingLastSeenAt &&
				(!handoff ||
					liveProfileStateLastSeenAt(db, canonicalProfileId, state, handoff) !==
						plan.incomingLastSeenAt)
			) {
				recordProfileSnapshot(
					db,
					canonicalProfileId,
					"backup_identity_merge",
					plan.incomingLastSeenAt,
				);
			}
			syncIdentitySearchIndexForProfileIds(db, [canonicalProfileId]);
		}
	}
	if (handoff?.retry) {
		// Ordinary upserts retain non-empty strings and maximum counts.
		// Only profiles participating in a handle collision or reassignment
		// need the complete winning observation written back.
		const refresh: string[] = [];
		for (const { id, changed, contested, payload } of handoff.scratch
			.prepare("select id,changed,contested,payload from matched")
			.iterate() as Iterable<{
			id: string;
			changed: number;
			contested: number;
			payload: string;
		}>) {
			if (refresh.length === 256)
				syncIdentitySearchIndexForProfileIds(db, refresh.splice(0));
			refresh.push(id);
			if (contested && changed) {
				const state = backupProfileDefaults(JSON.parse(payload)) as ProfileRow;
				state.raw_json = repairRawIdentity(
					state.raw_json,
					canonicalExternalUserId(id)!,
					state.handle,
				);
				writeProfileState(db, id, state);
			}
			// Keep bio entities in sync with the final bio so replay is stable.
			syncProfileBioEntitiesForProfileId(db, id, { preserveLastSeen: true });
		}
		syncIdentitySearchIndexForProfileIds(db, refresh);
	}
}

function writeProfileState(db: Database, id: string, state: ProfileRow) {
	db.prepare(
		`update profiles set ${PROFILE_MUTABLE_COLUMNS.map((column) => `${column} = ?`).join(", ")} where id = ?`,
	).run(...PROFILE_MUTABLE_COLUMNS.map((column) => state[column]), id);
}

function repairRawIdentity(
	rawJson: string,
	externalUserId: string,
	username: string,
) {
	const raw = parseJsonObject(rawJson) ?? {};
	raw.id = externalUserId;
	if ("id_str" in raw) raw.id_str = externalUserId;
	if ("rest_id" in raw) raw.rest_id = externalUserId;
	if (raw.legacy && typeof raw.legacy === "object") {
		const legacy = { ...(raw.legacy as Record<string, unknown>) };
		if ("id_str" in legacy) legacy.id_str = externalUserId;
		raw.legacy = legacy;
	}
	if (username) raw.username = username;
	return JSON.stringify(raw);
}

export function repairCanonicalProfileRawIdentity(
	db: Database,
	profileId: string,
	externalUserId: string,
	authoritativeUsername: string,
) {
	const row = db
		.prepare("select raw_json from profiles where id = ?")
		.get(profileId) as { raw_json: string } | undefined;
	if (!row) return false;
	db.prepare("update profiles set raw_json = ? where id = ?").run(
		repairRawIdentity(row.raw_json, externalUserId, authoritativeUsername),
		profileId,
	);
	return true;
}

function collisionHandle(
	db: Database,
	profileId: string,
	prefix: string,
	unavailableHandleKeys: Pick<ReadonlySet<string>, "has"> = new Set(),
) {
	const digest = createHash("sha1")
		.update(profileId)
		.digest("hex")
		.slice(0, 12);
	const base = `${prefix}_${digest}`;
	let candidate = base;
	let suffix = 1;
	while (
		unavailableHandleKeys.has(profileHandleKey(candidate)) ||
		db
			.prepare(`select 1 from profiles where ${HANDLE_COLLISION_WHERE_SQL}`)
			.get(
				profileHandleKey(candidate),
				profileHandleKey(candidate),
				candidate,
				profileId,
			)
	) {
		candidate = `${base}_${suffix++}`;
	}
	return candidate;
}

export function allocateReservedProfileHandle(
	db: Database,
	profileId: string,
	kind: "stub" | "stale" = "stub",
	unavailableHandleKeys: Pick<ReadonlySet<string>, "has"> = new Set(),
) {
	return collisionHandle(
		db,
		profileId,
		`birdclaw_${kind}`,
		unavailableHandleKeys,
	);
}

function mergeCurrentProfile(
	db: Database,
	oldProfileId: string,
	newProfileId: string,
	externalUserId: string,
	incomingHandle: string,
	preserveTargetMutableState: boolean,
	skipSourceSnapshot: boolean,
	skipCanonicalSnapshot: boolean,
) {
	const source = db
		.prepare("select * from profiles where id = ?")
		.get(oldProfileId) as ProfileRow | undefined;
	const target = db
		.prepare("select * from profiles where id = ?")
		.get(newProfileId) as ProfileRow | undefined;
	if (!source) return;
	if (!target) {
		if (!skipSourceSnapshot) {
			recordProfileSnapshot(db, oldProfileId, "identity_merge");
		}
		const sourceHandle = source.handle;
		db.prepare("update profiles set handle = ? where id = ?").run(
			allocateReservedProfileHandle(
				db,
				oldProfileId,
				"stale",
				new Set([profileHandleKey(sourceHandle)]),
			),
			oldProfileId,
		);
		db.prepare(
			`insert into profiles (
			 id, handle, display_name, bio, followers_count, following_count,
			 public_metrics_json, avatar_hue, avatar_url, location, url,
			 verified_type, entities_json, raw_json, created_at
			) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			newProfileId,
			sourceHandle,
			source.display_name,
			source.bio,
			source.followers_count,
			source.following_count,
			source.public_metrics_json,
			source.avatar_hue,
			source.avatar_url,
			source.location,
			source.url,
			source.verified_type,
			source.entities_json,
			repairRawIdentity(
				source.raw_json,
				externalUserId,
				incomingHandle || sourceHandle,
			),
			source.created_at,
		);
		return;
	}

	if (!skipCanonicalSnapshot) {
		recordProfileSnapshot(db, newProfileId, "pre_identity_merge");
	}
	if (!skipSourceSnapshot) {
		recordProfileSnapshot(db, oldProfileId, "identity_merge");
	}
	if (preserveTargetMutableState) {
		db.prepare(
			"update profiles set created_at = min(created_at, ?) where id = ?",
		).run(source.created_at, newProfileId);
		return;
	}
	const targetHandleIsPlaceholder =
		isReservedPlaceholderHandle(target.handle, externalUserId) ||
		(target.display_name === target.handle &&
			!target.bio &&
			target.followers_count === 0 &&
			target.following_count === 0 &&
			!meaningfulJson(target.public_metrics_json) &&
			!target.avatar_url &&
			!target.location &&
			!target.url &&
			!target.verified_type &&
			!meaningfulJson(target.entities_json) &&
			!meaningfulProfileRaw(target.raw_json));
	const mergedHandle =
		!target.handle || targetHandleIsPlaceholder ? source.handle : target.handle;
	const targetDisplayIsPlaceholder =
		!target.display_name ||
		target.display_name === target.handle ||
		targetHandleIsPlaceholder;
	const targetBioIsPlaceholder =
		!target.bio || target.bio.startsWith("Imported from archive user ");
	const rawJson = repairRawIdentity(
		meaningfulProfileRaw(target.raw_json) ? target.raw_json : source.raw_json,
		externalUserId,
		mergedHandle,
	);
	if (profileHandleKey(mergedHandle) === profileHandleKey(source.handle)) {
		db.prepare("update profiles set handle = ? where id = ?").run(
			allocateReservedProfileHandle(
				db,
				oldProfileId,
				"stale",
				new Set([profileHandleKey(source.handle)]),
			),
			oldProfileId,
		);
	}
	db.prepare(
		`update profiles set
			handle = ?, display_name = ?, bio = ?, followers_count = ?,
			following_count = ?, public_metrics_json = ?, avatar_hue = ?,
			avatar_url = ?, location = ?, url = ?, verified_type = ?,
			entities_json = ?, raw_json = ?, created_at = ?
		 where id = ?`,
	).run(
		mergedHandle,
		targetDisplayIsPlaceholder && source.display_name
			? source.display_name
			: target.display_name,
		targetBioIsPlaceholder && source.bio ? source.bio : target.bio,
		Math.max(source.followers_count, target.followers_count),
		Math.max(source.following_count, target.following_count),
		meaningfulJson(target.public_metrics_json)
			? target.public_metrics_json
			: source.public_metrics_json,
		target.avatar_hue !== 0 ? target.avatar_hue : source.avatar_hue,
		target.avatar_url ?? source.avatar_url,
		target.location || source.location,
		target.url || source.url,
		target.verified_type || source.verified_type,
		meaningfulJson(target.entities_json)
			? target.entities_json
			: source.entities_json,
		rawJson,
		target.created_at <= source.created_at
			? target.created_at
			: source.created_at,
		newProfileId,
	);
}

function mergeProfileAffiliations(
	db: Database,
	oldProfileId: string,
	newProfileId: string,
) {
	const rows = db
		.prepare(
			`select * from profile_affiliations
			 where subject_profile_id = ? or organization_profile_id = ?`,
		)
		.all(oldProfileId, oldProfileId) as Array<Record<string, unknown>>;
	// Once both edges share a key the upsert retains only the newer label.
	// Preserve the member's active labels without dating its profile at merge time.
	const collisions = db
		.prepare(`
		select a.subject_profile_id from profile_affiliations a
		join profile_affiliations b using(subject_profile_id)
		where a.organization_profile_id=? and b.organization_profile_id=?
		  and a.subject_profile_id not in (?,?) and a.is_active=1 and b.is_active=1
		  and nullif(a.label,'') <> nullif(b.label,'')
	`)
		.iterate(
			oldProfileId,
			newProfileId,
			oldProfileId,
			newProfileId,
		) as Iterable<{ subject_profile_id: string }>;
	for (const { subject_profile_id } of collisions)
		recordProfileSnapshot(
			db,
			subject_profile_id,
			"affiliation_merge",
			new Date(0).toISOString(),
		);
	const affectedSubjects = new Set<string>();
	for (const row of rows) {
		affectedSubjects.add(
			row.subject_profile_id === oldProfileId
				? newProfileId
				: String(row.subject_profile_id),
		);
	}
	db.prepare(
		"delete from profile_affiliations where subject_profile_id = ? or organization_profile_id = ?",
	).run(oldProfileId, oldProfileId);
	const insert = db.prepare(`
		insert into profile_affiliations (
			subject_profile_id, organization_profile_id, organization_name,
			organization_handle, badge_url, url, label, source, is_active,
			first_seen_at, last_seen_at, raw_json, updated_at
		) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		on conflict(subject_profile_id, organization_profile_id) do update set
			organization_name = coalesce(nullif(case when excluded.updated_at > profile_affiliations.updated_at then excluded.organization_name else profile_affiliations.organization_name end, ''), profile_affiliations.organization_name, excluded.organization_name),
			organization_handle = coalesce(nullif(case when excluded.updated_at > profile_affiliations.updated_at then excluded.organization_handle else profile_affiliations.organization_handle end, ''), profile_affiliations.organization_handle, excluded.organization_handle),
			badge_url = coalesce(nullif(case when excluded.updated_at > profile_affiliations.updated_at then excluded.badge_url else profile_affiliations.badge_url end, ''), profile_affiliations.badge_url, excluded.badge_url),
			url = coalesce(nullif(case when excluded.updated_at > profile_affiliations.updated_at then excluded.url else profile_affiliations.url end, ''), profile_affiliations.url, excluded.url),
			label = coalesce(nullif(case when excluded.updated_at > profile_affiliations.updated_at then excluded.label else profile_affiliations.label end, ''), profile_affiliations.label, excluded.label),
			source = coalesce(nullif(case when excluded.updated_at > profile_affiliations.updated_at then excluded.source else profile_affiliations.source end, ''), profile_affiliations.source, excluded.source),
			is_active = case when excluded.updated_at > profile_affiliations.updated_at then excluded.is_active else profile_affiliations.is_active end,
			first_seen_at = min(profile_affiliations.first_seen_at, excluded.first_seen_at),
			last_seen_at = max(profile_affiliations.last_seen_at, excluded.last_seen_at),
			raw_json = coalesce(nullif(case when excluded.updated_at > profile_affiliations.updated_at then excluded.raw_json else profile_affiliations.raw_json end, '{}'), nullif(profile_affiliations.raw_json, '{}'), nullif(excluded.raw_json, '{}'), '{}'),
			updated_at = max(profile_affiliations.updated_at, excluded.updated_at)
	`);
	for (const row of rows) {
		insert.run(
			row.subject_profile_id === oldProfileId
				? newProfileId
				: row.subject_profile_id,
			row.organization_profile_id === oldProfileId
				? newProfileId
				: row.organization_profile_id,
			row.organization_name,
			row.organization_handle,
			row.badge_url,
			row.url,
			row.label,
			row.source,
			row.is_active,
			row.first_seen_at,
			row.last_seen_at,
			row.raw_json,
			row.updated_at,
		);
	}
	return affectedSubjects;
}

const PROFILE_EXTERNAL_IDS = [
	["follow_snapshot_members", "profile_id", "external_user_id"],
	["follow_edges", "profile_id", "external_user_id"],
	["follow_events", "profile_id", "external_user_id"],
	["x_lists", "owner_profile_id", "owner_external_user_id"],
	["x_list_members", "profile_id", "external_user_id"],
] as const;

// Check both the untouched destination and the union before folding.
function checkAliasReferences(
	db: Database,
	alias: string,
	canonical: string,
	user: string,
	collision: Error,
) {
	for (const [table, profile, external] of PROFILE_EXTERNAL_IDS) {
		if (
			db
				.prepare(
					`select 1 from ${table} where ${profile} in (?,?) and nullif(${external},'')<>? limit 1`,
				)
				.get(alias, canonical, user)
		)
			throw collision;
	}
}

function normalizeCanonicalProfileExternalIds(
	db: Database,
	profileId: string,
	externalUserId: string,
) {
	for (const [table, profileColumn, externalColumn] of PROFILE_EXTERNAL_IDS) {
		db.prepare(
			`update ${table} set ${externalColumn} = ? where ${profileColumn} = ?`,
		).run(externalUserId, profileId);
	}
}

function mergeProfileReferences(
	db: Database,
	oldProfileId: string,
	newProfileId: string,
	externalUserId: string,
) {
	const affectedSubjects = mergeProfileAffiliations(
		db,
		oldProfileId,
		newProfileId,
	);
	rekeyProfileSnapshots(db, oldProfileId, newProfileId);

	db.prepare(`
		insert into profile_bio_entities select ?, kind, value, source, is_active,
			first_seen_at, last_seen_at, raw_json
		from profile_bio_entities where profile_id = ?
		on conflict(profile_id, kind, value) do update set
			is_active = case when excluded.last_seen_at > profile_bio_entities.last_seen_at then excluded.is_active else profile_bio_entities.is_active end,
			first_seen_at = min(profile_bio_entities.first_seen_at, excluded.first_seen_at),
			last_seen_at = max(profile_bio_entities.last_seen_at, excluded.last_seen_at),
			source = coalesce(nullif(case when excluded.last_seen_at > profile_bio_entities.last_seen_at then excluded.source else profile_bio_entities.source end, ''), profile_bio_entities.source, excluded.source),
			raw_json = coalesce(nullif(case when excluded.last_seen_at > profile_bio_entities.last_seen_at then excluded.raw_json else profile_bio_entities.raw_json end, '{}'), nullif(profile_bio_entities.raw_json, '{}'), nullif(excluded.raw_json, '{}'), '{}')
	`).run(newProfileId, oldProfileId);
	db.prepare("delete from profile_bio_entities where profile_id = ?").run(
		oldProfileId,
	);
	db.prepare(
		"delete from identity_search_index where profile_id in (?, ?)",
	).run(oldProfileId, newProfileId);

	for (const [table, column] of [
		["tweets", "author_profile_id"],
		["dm_conversations", "participant_profile_id"],
		["dm_messages", "sender_profile_id"],
		["follow_events", "profile_id"],
		["x_lists", "owner_profile_id"],
	] as const) {
		db.prepare(`update ${table} set ${column} = ? where ${column} = ?`).run(
			newProfileId,
			oldProfileId,
		);
	}
	db.prepare(
		"update follow_events set external_user_id = ? where profile_id = ?",
	).run(externalUserId, newProfileId);
	db.prepare(
		"update x_lists set owner_external_user_id = ? where owner_profile_id = ?",
	).run(externalUserId, newProfileId);

	for (const table of ["blocks", "mutes"] as const) {
		db.prepare(`
			insert into ${table} (account_id, profile_id, source, created_at)
			select account_id, ?, source, created_at from ${table} where profile_id = ?
			on conflict(account_id, profile_id) do update set
				created_at = min(${table}.created_at, excluded.created_at),
				source = case when excluded.created_at > ${table}.created_at then excluded.source else ${table}.source end
		`).run(newProfileId, oldProfileId);
		db.prepare(`delete from ${table} where profile_id = ?`).run(oldProfileId);
	}

	db.prepare(`
		insert into follow_snapshot_members (snapshot_id, profile_id, external_user_id, position)
		select snapshot_id, ?, ?, position from follow_snapshot_members where profile_id = ?
		on conflict(snapshot_id, profile_id) do update set
			external_user_id = excluded.external_user_id,
			position = min(follow_snapshot_members.position, excluded.position)
	`).run(newProfileId, externalUserId, oldProfileId);
	db.prepare("delete from follow_snapshot_members where profile_id = ?").run(
		oldProfileId,
	);

	db.prepare(`
		insert into follow_edges (
			account_id, direction, profile_id, external_user_id, source, current,
			first_seen_at, last_seen_at, ended_at, updated_at
		)
		select account_id, direction, ?, ?, source, current,
			first_seen_at, last_seen_at, ended_at, updated_at
		from follow_edges where profile_id = ?
		on conflict(account_id, direction, profile_id) do update set
			external_user_id = excluded.external_user_id,
			current = case when excluded.updated_at > follow_edges.updated_at then excluded.current else follow_edges.current end,
			first_seen_at = min(follow_edges.first_seen_at, excluded.first_seen_at),
			last_seen_at = max(follow_edges.last_seen_at, excluded.last_seen_at),
			ended_at = case when excluded.updated_at > follow_edges.updated_at then excluded.ended_at else follow_edges.ended_at end,
			source = coalesce(nullif(case when excluded.updated_at > follow_edges.updated_at then excluded.source else follow_edges.source end, ''), follow_edges.source, excluded.source),
			updated_at = max(follow_edges.updated_at, excluded.updated_at)
	`).run(newProfileId, externalUserId, oldProfileId);
	db.prepare("delete from follow_edges where profile_id = ?").run(oldProfileId);

	db.prepare(`
		insert into x_list_members (
			account_id, list_id, profile_id, external_user_id, source, current,
			first_seen_at, last_seen_at, ended_at, raw_json, updated_at
		)
		select account_id, list_id, ?, ?, source, current,
			first_seen_at, last_seen_at, ended_at, raw_json, updated_at
		from x_list_members where profile_id = ?
		on conflict(account_id, list_id, profile_id) do update set
			external_user_id = excluded.external_user_id,
			current = case when excluded.updated_at > x_list_members.updated_at then excluded.current else x_list_members.current end,
			first_seen_at = min(x_list_members.first_seen_at, excluded.first_seen_at),
			last_seen_at = max(x_list_members.last_seen_at, excluded.last_seen_at),
			ended_at = case when excluded.updated_at > x_list_members.updated_at then excluded.ended_at else x_list_members.ended_at end,
			source = coalesce(nullif(case when excluded.updated_at > x_list_members.updated_at then excluded.source else x_list_members.source end, ''), x_list_members.source, excluded.source),
			raw_json = coalesce(nullif(case when excluded.updated_at > x_list_members.updated_at then excluded.raw_json else x_list_members.raw_json end, '{}'), nullif(x_list_members.raw_json, '{}'), nullif(excluded.raw_json, '{}'), '{}'),
			updated_at = max(x_list_members.updated_at, excluded.updated_at)
	`).run(newProfileId, externalUserId, oldProfileId);
	db.prepare("delete from x_list_members where profile_id = ?").run(
		oldProfileId,
	);
	affectedSubjects.add(newProfileId);
	return affectedSubjects;
}

function mergeOrRekeyProfile(
	db: Database,
	oldProfileId: string,
	newProfileId: string,
	externalUserId: string,
	incomingHandle: string,
	preserveTargetMutableState = false,
	skipSourceSnapshot = false,
	skipCanonicalSnapshot = false,
) {
	if (oldProfileId === newProfileId) return new Set([newProfileId]);
	mergeCurrentProfile(
		db,
		oldProfileId,
		newProfileId,
		externalUserId,
		incomingHandle,
		preserveTargetMutableState,
		skipSourceSnapshot,
		skipCanonicalSnapshot,
	);
	const affectedSubjects = mergeProfileReferences(
		db,
		oldProfileId,
		newProfileId,
		externalUserId,
	);
	db.prepare("delete from profiles where id = ?").run(oldProfileId);
	return affectedSubjects;
}

export function profileRawIdentityVetoesExternalUserId(
	rawJson: string,
	externalUserId: string,
) {
	const evidence = getProfileRawIdentityEvidence(rawJson);
	return (
		evidence.kind === "contradictory" ||
		(evidence.kind === "consistent" &&
			evidence.externalUserId !== externalUserId) ||
		identityConflictIds(rawJson).includes(externalUserId)
	);
}

export function reconcileCanonicalXProfileIdentity({
	db,
	externalUserId,
	canonicalProfileId,
	incomingHandle,
	provenLegacyProfileIds = new Set<string>(),
	foreignSelf,
	discoverLegacyProfiles = true,
	normalizeExternalIds = true,
	preserveObservationDates = false,
	skipCanonicalSnapshot = false,
	preserveCanonicalMutableStateForLegacyProfileIds = new Set<string>(),
	skipIdentityMergeSnapshotForLegacyProfileIds = new Set<string>(),
	unavailableHandleKeys,
	canReassignHandleCollision,
}: {
	db: Database;
	externalUserId: string;
	canonicalProfileId: string;
	incomingHandle: string;
	provenLegacyProfileIds?: ReadonlySet<string>;
	foreignSelf?: string;
	discoverLegacyProfiles?: boolean;
	normalizeExternalIds?: boolean;
	preserveObservationDates?: boolean;
	skipCanonicalSnapshot?: boolean;
	preserveCanonicalMutableStateForLegacyProfileIds?: ReadonlySet<string>;
	skipIdentityMergeSnapshotForLegacyProfileIds?: ReadonlySet<string>;
	unavailableHandleKeys?: {
		has: (handle: string, excludeId?: string) => boolean;
		add?: (handle: string) => void;
	};
	canReassignHandleCollision?: (collision: ProfileIdentityCollision) => boolean;
}) {
	const explicitLegacyIds = [...provenLegacyProfileIds];
	const explicitClause =
		explicitLegacyIds.length > 0
			? ` or id in (${explicitLegacyIds.map(() => "?").join(",")})`
			: "";
	const profiles = db
		.prepare(
			`select id, handle, raw_json from profiles
			 where id = ? or id = 'profile_me' or lower(handle) = lower(?)
			    or (case when json_valid(raw_json) then cast(json_extract(raw_json, '$.id') as text) end) = ?
			    or (case when json_valid(raw_json) then cast(json_extract(raw_json, '$.id_str') as text) end) = ?
			    or (case when json_valid(raw_json) then cast(json_extract(raw_json, '$.rest_id') as text) end) = ?
			    or (case when json_valid(raw_json) then cast(json_extract(raw_json, '$.legacy.id_str') as text) end) = ?
			    ${explicitClause}
			 order by id`,
		)
		.all(
			canonicalProfileId,
			incomingHandle,
			externalUserId,
			externalUserId,
			externalUserId,
			externalUserId,
			...explicitLegacyIds,
		) as Array<{
		id: string;
		handle: string;
		raw_json: string;
	}>;
	observeProfileIdentityCandidateCountForTests?.(profiles.length);
	const provenLegacyIds = profiles
		.filter((profile) => {
			if (foreignSelf && profile.id === "profile_me") return false;
			if (profile.id === canonicalProfileId) return false;
			const canonicalId = canonicalExternalUserId(profile.id);
			if (canonicalId) return false;
			if (
				profileRawIdentityVetoesExternalUserId(profile.raw_json, externalUserId)
			) {
				return false;
			}
			return (
				(discoverLegacyProfiles &&
					provenExternalUserId(profile.raw_json) === externalUserId) ||
				provenLegacyProfileIds.has(profile.id)
			);
		})
		.map((profile) => profile.id);
	const affectedSubjects = new Set<string>([canonicalProfileId]);
	for (const profileId of provenLegacyIds) {
		for (const subjectId of mergeOrRekeyProfile(
			db,
			profileId,
			canonicalProfileId,
			externalUserId,
			incomingHandle,
			preserveCanonicalMutableStateForLegacyProfileIds.has(profileId),
			skipIdentityMergeSnapshotForLegacyProfileIds.has(profileId),
			skipCanonicalSnapshot,
		)) {
			affectedSubjects.add(subjectId);
		}
	}
	// Translating an incoming alias is not proof for stored List or follow IDs.
	if (normalizeExternalIds && canonicalProfileId !== foreignSelf)
		normalizeCanonicalProfileExternalIds(
			db,
			canonicalProfileId,
			externalUserId,
		);

	const canonical = db
		.prepare("select raw_json, handle from profiles where id = ?")
		.get(canonicalProfileId) as
		| { raw_json: string; handle: string }
		| undefined;
	if (canonical) {
		db.prepare("update profiles set raw_json = ? where id = ?").run(
			repairRawIdentity(canonical.raw_json, externalUserId, ""),
			canonicalProfileId,
		);
	}

	const incomingKey = profileHandleKey(incomingHandle);
	const collisions = db
		.prepare(
			`select id, handle, raw_json from profiles
			 where ${HANDLE_COLLISION_WHERE_SQL} order by id`,
		)
		.all(
			incomingKey,
			incomingKey,
			incomingHandle,
			canonicalProfileId,
		) as Array<{
		id: string;
		handle: string;
		raw_json: string;
	}>;
	const blockedHandleProfileIds: string[] = [];
	for (const collision of collisions) {
		if (
			(collision.id === "profile_me" &&
				(foreignSelf ||
					profileRawIdentityVetoesExternalUserId(
						collision.raw_json,
						externalUserId,
					) ||
					profileIdentityHasConflict(collision.raw_json, externalUserId))) ||
			(canReassignHandleCollision && !canReassignHandleCollision(collision))
		) {
			blockedHandleProfileIds.push(collision.id);
			continue;
		}
		if (!preserveObservationDates) {
			recordProfileSnapshot(db, collision.id, "handle_collision");
		} else {
			// A backup is not a fresh observation. Keep a dated state untouched;
			// archive an undated state at the epoch, as the numeric matcher does.
			const holder = currentProfileRow(db, collision.id);
			if (holder && !liveProfileStateLastSeenAt(db, collision.id, holder))
				recordProfileSnapshot(
					db,
					collision.id,
					"handle_collision",
					new Date(0).toISOString(),
				);
		}
		const staleHandle = allocateReservedProfileHandle(
			db,
			collision.id,
			"stale",
			unavailableHandleKeys
				? {
						has: (handle: string) =>
							unavailableHandleKeys.has(handle, collision.id),
					}
				: undefined,
		);
		unavailableHandleKeys?.add?.(staleHandle);
		db.prepare("update profiles set handle = ? where id = ?").run(
			staleHandle,
			collision.id,
		);
		affectedSubjects.add(collision.id);
	}

	for (const profileId of affectedSubjects) {
		if (
			foreignSelf === canonicalProfileId &&
			!provenLegacyIds.length &&
			blockedHandleProfileIds.includes("profile_me") &&
			profileId === canonicalProfileId
		)
			continue;
		if (!db.prepare("select 1 from profiles where id = ?").get(profileId))
			continue;
		// Rekeying also imported the alias's bio entities. Recompute their
		// active flags without dating an unchanged bio again on replay.
		syncProfileBioEntitiesForProfileId(db, profileId, {
			preserveLastSeen: preserveObservationDates,
		});
	}
	syncIdentitySearchIndexForProfileIds(db, [...affectedSubjects]);

	return {
		profileId: canonicalProfileId,
		provenLegacyIds,
		freedProfileIds: collisions
			.filter((collision) => !blockedHandleProfileIds.includes(collision.id))
			.map((collision) => collision.id),
		blockedHandleProfileIds,
		handleKey: profileHandleKey(incomingHandle),
	};
}

export const __test__ = {
	setCandidateCountObserver(observer: ((count: number) => void) | undefined) {
		observeProfileIdentityCandidateCountForTests = observer;
	},
};
