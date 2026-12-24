import type { Database } from "./sqlite";
import type { BackupManifest } from "./backup";
import { inputRows } from "./backup-input";
import { readSyncCache, writeSyncCache } from "./sync-cache";
import {
	BACKUP_TABLE_CODECS,
	type BackupJsonRecord as Row,
} from "./backup-table-codecs";
import {
	allocateReservedProfileHandle,
	getProfileRawIdentityEvidence,
	preserveBackupSelfState,
	profileIdentityHasConflict,
	profileRawIdentityVetoesExternalUserId,
} from "./profile-identity";
import { remapBackupSnapshot } from "./profile-history";

const SELF = "profile_me";
function numeric(value: unknown) {
	return typeof value === "string" && /^[1-9][0-9]*$/u.test(value)
		? value
		: undefined;
}
function canonical(key: unknown) {
	return typeof key === "string"
		? /^profile_user_([1-9][0-9]*)$/u.exec(key)?.[1]
		: undefined;
}
function rawId(raw: unknown) {
	const evidence = getProfileRawIdentityEvidence(raw);
	return evidence.kind === "consistent"
		? numeric(evidence.externalUserId)
		: undefined;
}

function storedIdentity(db: Database, defaultId?: string, key = SELF) {
	const profile = db
		.prepare("select raw_json from profiles where id=?")
		.get(key) as { raw_json: string } | undefined;
	const snapshots = db.prepare(
		"select raw_json from profile_snapshots where profile_id=?",
	);
	let id = rawId(profile?.raw_json);
	let conflict = false;
	for (const { raw_json } of snapshots.iterate(key) as Iterable<{
		raw_json: string;
	}>) {
		const seen = rawId(raw_json);
		if (id && seen && id !== seen) conflict = true;
		id ??= seen;
	}
	const expected = id ?? defaultId;
	function veto(raw: string) {
		return expected
			? profileRawIdentityVetoesExternalUserId(raw, expected)
			: getProfileRawIdentityEvidence(raw).kind === "contradictory";
	}
	if (id && defaultId && id !== defaultId) conflict = true;
	if (profile && veto(profile.raw_json)) conflict = true;
	for (const { raw_json } of snapshots.iterate(key) as Iterable<{
		raw_json: string;
	}>)
		if (veto(raw_json)) conflict = true;
	return { profile, id, conflict };
}

// Account-free archives lose their last self marker when the alias is
// folded. Keep a local marker for a verified fold or the original archive
// used to initialize this database. A foreign merge cannot replace it.
const selfMarker = "backup:self-owner:v1";

function validOwnerClaim(db: Database, id: string) {
	const defaults = db
		.prepare("select external_user_id from accounts where is_default=1")
		.all() as Row[];
	const known = numeric(defaults[0]?.external_user_id);
	return (
		defaults.length <= 1 &&
		(!known || known === id) &&
		!storedIdentity(db, id).conflict &&
		!storedIdentity(db, id, `profile_user_${id}`).conflict
	);
}
function savedOwner(db: Database) {
	const id = numeric(readSyncCache<string>(selfMarker, db)?.value);
	return id && validOwnerClaim(db, id) ? id : undefined;
}

export function rememberBackupOwner(db: Database, id: unknown) {
	const owner = numeric(id);
	if (owner && validOwnerClaim(db, owner))
		writeSyncCache(selfMarker, owner, db);
}

// The manifest and these records come from the same read snapshot. Older
// schema 8 exports have only the account and profile records.
export function exportedSelfId(db: Database) {
	const accounts = db
		.prepare("select external_user_id,is_default from accounts limit 2")
		.all() as Row[];
	const sole =
		accounts.length === 1 && accounts[0]?.is_default === 1
			? numeric(accounts[0].external_user_id)
			: undefined;
	const self = storedIdentity(db, sole);
	return self.conflict ? undefined : (self.id ?? sole ?? savedOwner(db));
}

// Complete the translation in the private input database. No insert, fold
// or handle reservation in the destination may run before this succeeds.
export function prepareBackupIdentity(
	db: Database,
	scratch: Database,
	manifest: BackupManifest,
	repoPath: string,
) {
	function refuse(reason: string): never {
		throw new Error(
			`Cannot merge backup ${JSON.stringify(repoPath)} (${String(manifest.backupHash).slice(0, 12)}): ${reason}. Nothing was changed. Export again with a current version of Birdclaw that records the numeric X ID, keep the archives separate, or use --restore only on a disposable copy.`,
		);
	}
	const fresh = !BACKUP_TABLE_CODECS.some(({ name }) =>
		db.prepare(`select 1 from ${name} limit 1`).get(),
	);
	const accounts = [...inputRows(scratch, "accounts")];
	const local = db.prepare("select * from accounts").all() as Row[];
	const localDefaults = local.filter((row) => row.is_default === 1);
	const localAccount =
		localDefaults.length === 1 ? localDefaults[0] : undefined;
	const defaultId = numeric(localAccount?.external_user_id);
	const {
		profile: localSelf,
		id: independentId,
		conflict,
	} = storedIdentity(db, defaultId);
	if (conflict)
		refuse("the destination has conflicting IDs for its self profile");
	const localRawId = rawId(localSelf?.raw_json);
	const priorFold = !fresh ? savedOwner(db) : undefined;
	const localOwner =
		independentId ?? (local.length === 1 ? defaultId : undefined) ?? priorFold;
	if (localAccount && local.length === 1 && localOwner)
		localAccount.external_user_id = localOwner;
	const source = new Set<string>();
	function claim(value: unknown) {
		const id = numeric(value);
		if (id) source.add(id);
	}
	if (manifest.selfUserId !== undefined) {
		if (!numeric(manifest.selfUserId)) refuse("invalid manifest self ID");
		claim(manifest.selfUserId);
	}
	if (accounts.length === 1 && accounts[0]?.is_default === 1)
		claim(accounts[0].external_user_id);
	scratch.exec(`create table incoming_profiles(id text primary key,owner text,raw text) without rowid;
		create table changes(k integer primary key,payload text);
		create table conversations(id text primary key,account text) without rowid;
		create table incoming_dms(id text primary key, conversation text, direction text) without rowid;
		create table incoming_snapshots(id text primary key,account text,target text unique) without rowid;
		create table orphan_events(id text primary key) without rowid;
		create table orphan_chats(id text primary key) without rowid;
		create table author_claims(id text,owner text, primary key(id,owner)) without rowid`);
	const rememberProfile = scratch.prepare(
		"insert into incoming_profiles values(?,?,?)",
	);
	const lookup = scratch.prepare(
		"select owner,raw from incoming_profiles where id=?",
	);
	const profile = db.prepare("select raw_json from profiles where id=?");
	const proof = (row: Row) => {
		const evidence = getProfileRawIdentityEvidence(row.raw_json);
		if (evidence.kind === "contradictory")
			refuse("conflicting raw X IDs for profile_me");
		claim(rawId(row.raw_json));
	};
	let sourceSelf: Row | undefined;
	for (const row of inputRows(scratch, "profiles")) {
		const id = String(row.id);
		if (id === SELF) {
			proof(row);
			sourceSelf = row;
		}
		if (lookup.get(id)) refuse("duplicate incoming profile key");
		rememberProfile.run(
			id,
			canonical(id) ?? rawId(row.raw_json) ?? null,
			canonical(id) ? null : String(row.raw_json ?? "{}"),
		);
	}
	const rememberEvidence = scratch.prepare(
		"update incoming_profiles set owner=? where id=? and owner is null",
	);
	for (const row of inputRows(scratch, "profile_snapshots")) {
		if (row.profile_id === SELF) proof(row);
		else {
			const seen = rawId(row.raw_json);
			if (seen && !canonical(row.profile_id))
				rememberEvidence.run(seen, String(row.profile_id));
		}
		const id =
			canonical(row.profile_id) ??
			(row.profile_id === SELF
				? undefined
				: (
						lookup.get(String(row.profile_id)) as
							| { owner: string | null }
							| undefined
					)?.owner);
		if (
			id &&
			profileRawIdentityVetoesExternalUserId(String(row.raw_json ?? "{}"), id)
		)
			refuse("disputed numeric identity in a profile snapshot");
	}
	if (source.size > 1)
		refuse("the backup disagrees about the numeric X ID of profile_me");
	const owner = source.values().next().value;
	if (owner && localSelf && !localOwner && owner === defaultId)
		refuse(
			"the destination has no independent proof for its multi-account self",
		);
	const incomingDefaults = accounts.filter((row) => row.is_default === 1);
	const incomingDefaultId = numeric(incomingDefaults[0]?.external_user_id);
	if (
		incomingDefaults.length > 1 ||
		(owner && incomingDefaultId && owner !== incomingDefaultId)
	)
		refuse("the backup has a conflicting default account");
	const hasSelf = Boolean(lookup.get(SELF));
	// A profile-only import can consolidate a known numeric profile, but
	// cannot establish ownership of any incoming archive-local alias.
	const localContact =
		!owner &&
		!hasSelf &&
		!accounts.length &&
		localRawId &&
		lookup.get(`profile_user_${localRawId}`);
	const canonicalOnly =
		localContact &&
		!scratch
			.prepare(`select 1 from input where
		case name when 'profiles' then json_extract(payload,'$.id') <> ?
			when 'profile_snapshots' then json_extract(payload,'$.profile_id') <> ?
			else 1 end limit 1`)
			.get(`profile_user_${localRawId}`, `profile_user_${localRawId}`);
	const target = owner ? `profile_user_${owner}` : undefined;
	const duplicate = target && lookup.get(target);
	// After a multi-account fold, matching defaults can refresh their
	// canonical row. This never establishes ownership of an unscoped alias.
	const refreshId =
		!owner &&
		!hasSelf &&
		defaultId &&
		defaultId === incomingDefaultId &&
		lookup.get(`profile_user_${defaultId}`) &&
		((localSelf && localOwner === defaultId) ||
			(!localSelf && profile.get(`profile_user_${defaultId}`)))
			? defaultId
			: undefined;
	const canonicalDefault =
		owner &&
		(!localOwner || owner === localOwner) &&
		owner === defaultId &&
		!localSelf &&
		target &&
		profile.get(target);
	if (
		!localSelf &&
		!localOwner &&
		!defaultId &&
		hasSelf &&
		duplicate &&
		target &&
		profile.get(target)
	)
		refuse("a matching contact cannot establish the destination owner");
	const same = Boolean(
		refreshId || (owner && (owner === localOwner || fresh || canonicalDefault)),
	);
	// Never introduce a legacy key if that would claim orphaned rows in
	// the destination. Check in batches to avoid a table scan per profile.
	const missing = new Set<string>();
	if (
		same &&
		!localSelf &&
		(duplicate || canonicalDefault) &&
		hasSelf &&
		!fresh
	)
		missing.add(SELF);
	function checkMissingProfiles() {
		if (!missing.size) return;
		const ids = [...missing];
		const slots = ids.map(() => "?").join(",");
		for (const { name, merge } of BACKUP_TABLE_CODECS) {
			const fields = merge.columns
				.filter((k) => k.endsWith("profile_id"))
				.map((k) => `${k} in (${slots})`);
			if (name === "ai_scores")
				fields.push(`entity_kind='profile' and entity_id in (${slots})`);
			if (name === "fxtwitter_observations")
				fields.push(`item_kind='profile' and item_id in (${slots})`);
			if (name === "profile_snapshots")
				fields.push(
					`exists(select 1 from json_each(case when json_valid(affiliations_json) then affiliations_json else '[]' end) as a where json_extract(case when a.type='object' then a.value else '{}' end,'$.organizationProfileId') in (${slots}))`,
				);
			if (
				fields.length &&
				db
					.prepare(`select 1 from ${name} where ${fields.join(" or ")} limit 1`)
					.get(...fields.flatMap(() => ids))
			)
				refuse("unproven destination references to a missing legacy profile");
		}
		missing.clear();
	}
	// Account-free organization backups may still consolidate an existing
	// affiliation when both identities independently prove the same ID.
	const organizations = new Map<string, Set<string>>();
	if (!accounts.length && !owner && !hasSelf && !local.length && !localSelf) {
		for (const row of db
			.prepare(`select distinct p.id,p.raw_json from profile_affiliations a
			join profiles p on p.id=a.organization_profile_id`)
			.iterate() as Iterable<{ id: string; raw_json: string }>) {
			const id = rawId(row.raw_json);
			if (
				!id ||
				canonical(row.id) ||
				!lookup.get(`profile_user_${id}`) ||
				storedIdentity(db, id, row.id).conflict
			)
				continue;
			const aliases = organizations.get(id) ?? new Set<string>();
			aliases.add(row.id);
			organizations.set(id, aliases);
		}
	}
	const profilesOnly =
		!owner &&
		!hasSelf &&
		!accounts.length &&
		!scratch
			.prepare("select 1 from input where name <> 'profiles' limit 1")
			.get();
	const foreignProfiles = new Set<string>();
	const protectedProfiles = new Set<string>();
	if (!same && !canonicalOnly) {
		protectedProfiles.add(SELF);
		if (localOwner || defaultId)
			protectedProfiles.add(`profile_user_${localOwner ?? defaultId}`);
		if (owner) foreignProfiles.add(`profile_user_${owner}`);
	}
	const keys = new Map<string, { key: string; owner?: string; account: Row }>();
	const assigned = new Set<string>();
	const accountIds = new Map<string, string>();
	const snapshots = new Map<string, string>();
	for (const input of accounts) {
		const old = String(input.id);
		const id =
			numeric(input.external_user_id) ??
			(accounts.length === 1 && input.is_default === 1 ? owner : undefined);
		if (!id && !fresh)
			refuse("an incoming account has no provable numeric X ID");
		const matches = id
			? local.filter((row) => numeric(row.external_user_id) === id)
			: [];
		if (matches.length > 1 || keys.has(old)) refuse("ambiguous account key");
		const existing = matches[0];
		if (
			!existing &&
			local.some((row) => row.id === old && !numeric(row.external_user_id))
		)
			refuse(
				"the destination already uses an unproven account key for its default account or another account",
			);
		if (
			!existing &&
			local.length > 1 &&
			localAccount &&
			!defaultId &&
			independentId &&
			id === independentId
		)
			refuse(
				"the default account has no verified numeric ID in this multi-account destination",
			);
		if (
			!existing &&
			local.length === 1 &&
			localAccount &&
			!defaultId &&
			independentId &&
			!accounts.some((a) => numeric(a.external_user_id) === independentId)
		)
			refuse(
				"adding another account would lose proof for the destination's sole account",
			);
		const key = existing
			? String(existing.id)
			: local.some((row) => row.id === old)
				? `account_x_${id}`
				: old;
		if (assigned.has(key) || (!existing && local.some((row) => row.id === key)))
			refuse("ambiguous account key");
		if (id && [...keys.values()].some((a) => a.owner === id))
			refuse("duplicate account ID");
		if (
			!existing &&
			!fresh &&
			BACKUP_TABLE_CODECS.some(
				({ name, merge }) =>
					merge.columns.includes("account_id") &&
					db
						.prepare(`select 1 from ${name} where account_id=? limit 1`)
						.get(key),
			)
		)
			refuse("the destination already uses an unproven account key");
		assigned.add(key);
		if (id) {
			accountIds.set(key, id);
			if (id !== localOwner && !fresh && !(same && id === (owner ?? refreshId)))
				foreignProfiles.add(`profile_user_${id}`);
		}
		for (const direction of ["followers", "following"]) {
			snapshots.set(
				`follow_snapshot_archive_${old}_${direction}`,
				`follow_snapshot_archive_${key}_${direction}`,
			);
		}
		const account: Row = { ...input, id: key };
		if (id) account.external_user_id = id;
		const adoptDefault =
			!localDefaults.length &&
			same &&
			input.is_default === 1 &&
			id === (owner ?? refreshId);
		if (!fresh)
			account.is_default = adoptDefault ? 1 : (existing?.is_default ?? 0);
		if (local.some((row) => row.handle === input.handle && row.id !== key))
			account.handle = existing?.handle ?? `@birdclaw_stale_${id}`;
		keys.set(old, {
			key,
			owner: id,
			account: !same && existing?.is_default === 1 ? existing : account,
		});
	}
	const keepSelf =
		same && hasSelf && (localSelf || duplicate || canonicalDefault);
	const mappedDefault =
		[...keys.values()].find((entry) => entry.account.is_default === 1)
			?.account ?? localAccount;
	const verifiedSelf =
		keepSelf && owner
			? {
					externalUserId: owner,
					...(mappedDefault?.external_user_id === owner
						? { username: String(mappedDefault.handle).replace(/^@/u, "") }
						: {}),
				}
			: undefined;
	const checkedIds = new Set<string>();
	function checkedTarget(id: string) {
		const checked = storedIdentity(db, id, `profile_user_${id}`);
		if (checked.conflict) refuse("disputed numeric target profile");
		if (checkedIds.size >= 2048) checkedIds.clear();
		checkedIds.add(id);
		return checked.profile;
	}
	const foldOwner = same
		? (owner ?? refreshId)
		: canonicalOnly
			? localRawId
			: undefined;
	const authorId = owner ?? (localContact ? localRawId : refreshId);
	const storedTarget = authorId ? checkedTarget(authorId) : undefined;
	// Same-owner reconciliation also rekeys local references. An explicit
	// numeric owner on one of those rows may veto, never authorize, a fold.
	const folding = keepSelf && target && (duplicate || storedTarget);
	const rekeysSelf =
		localSelf &&
		foldOwner &&
		(folding || lookup.get(`profile_user_${foldOwner}`));
	if (
		!independentId &&
		local.length === 1 &&
		defaultId &&
		!rekeysSelf &&
		[...assigned].some((key) => key !== localAccount?.id)
	) {
		if (localSelf)
			refuse(
				"the destination's sole account is the only proof of its self identity",
			);
		missing.add(SELF);
	}
	if (!fresh) {
		scratch.exec(
			"create index incoming_profile_owner on incoming_profiles(owner)",
		);
		const incomingOwner = scratch.prepare(
			"select 1 from incoming_profiles where owner=? limit 1",
		);
		const senders =
			db.prepare(`select distinct m.sender_profile_id sender,c.account_id,m.direction from dm_messages m
			left join dm_conversations c on c.id=m.conversation_id
			where m.sender_profile_id not glob 'profile_user_[0-9]*' or m.sender_profile_id=?
			or not exists(select 1 from profiles where id=m.sender_profile_id)`);
		for (const row of senders.iterate(
			`profile_user_${foldOwner}`,
		) as Iterable<Row>) {
			const key = String(row.sender);
			const numericSender = canonical(key);
			let id: string | undefined;
			if (key === SELF) id = rekeysSelf ? foldOwner : undefined;
			else if (numericSender) {
				if (
					(rekeysSelf && numericSender === foldOwner) ||
					(!profile.get(key) &&
						(numericSender === owner || incomingOwner.get(numericSender)))
				)
					id = numericSender;
			} else {
				const candidate =
					incomingId(key) ??
					rawId(
						(profile.get(key) as { raw_json: string } | undefined)?.raw_json,
					);
				if (
					candidate &&
					(lookup.get(key) || organizations.get(candidate)?.has(key))
				)
					id = candidate;
			}
			if (!id) continue;
			const receiver = numeric(
				local.find((a) => a.id === row.account_id)?.external_user_id,
			);
			if (row.direction === "outbound" && receiver !== id)
				refuse("a stored outbound DM has a different or unknown account");
			if (row.direction === "inbound" && (!receiver || receiver === id))
				refuse(
					"a stored inbound DM has a conflicting or unknown receiving account",
				);
		}
		// Canonical reconciliation also touches destination-only references.
		for (const table of [
			"x_lists",
			"x_list_members",
			"follow_snapshot_members",
			"follow_edges",
			"follow_events",
		]) {
			const prefix = table === "x_lists" ? "owner_" : "";
			const external = prefix + "external_user_id";
			const key = prefix + "profile_id";
			const references =
				db.prepare(`select distinct ${key} as profile, ${external} as id from ${table}
				where ${external} glob '[1-9]*' and ${external} not glob '*[^0-9]*'
				and ${key} <> 'profile_user_' || ${external}`);
			for (const row of references.iterate() as Iterable<{
				profile: string;
				id: string;
			}>) {
				const id =
					row.profile === SELF
						? foldOwner
						: (canonical(row.profile) ??
							storedIdentity(db, undefined, row.profile).id);
				if (
					id &&
					id !== row.id &&
					(id === owner || id === foldOwner || incomingOwner.get(id))
				)
					refuse(
						`a stored numeric ID in ${table} conflicts with a profile in the backup`,
					);
			}
		}
	}
	if (folding && !verifiedSelf) refuse("cannot verify the same-owner fold");
	// A numeric stub and a real self row can coexist in older exports. Do
	// not discard distinct live metadata just because one key is canonical.
	let omit: string | undefined;
	if (hasSelf && target && duplicate && !keepSelf) {
		let legacy: Row | undefined;
		let current: Row | undefined;
		for (const row of inputRows(scratch, "profiles")) {
			if (row.id === SELF) legacy = row;
			if (row.id === target) current = row;
		}
		if (!legacy || !current) refuse("incomplete self profiles");
		const stub =
			typeof current.handle === "string" &&
			current.handle.startsWith("birdclaw_stub_") &&
			!current.bio &&
			Object.keys(current).every(
				(k) =>
					["id", "handle", "bio", "raw_json"].includes(k) ||
					current[k] === legacy[k],
			) &&
			(current.raw_json === "{}" ||
				current.raw_json === JSON.stringify({ id: owner }));
		if (stub) omit = target;
		else if (
			Object.keys(legacy).every(
				(k) =>
					k === "id" ||
					k === "handle" ||
					(k === "raw_json" && legacy[k] === "{}") ||
					current[k] === legacy[k],
			)
		)
			omit = SELF;
		else refuse("the two incoming self profiles contain different live data");
	}
	const resolved = new Map<string, string>();
	const stubs = new Map<string, string>();
	function alias(explicit?: string, scoped?: string) {
		if (!owner && !explicit && !scoped && !fresh)
			refuse("the numeric X ID for profile_me is unproven");
		const id = explicit ?? scoped ?? owner;
		if (!id) return SELF;
		if (
			(id === localOwner &&
				localSelf &&
				!rekeysSelf &&
				(id !== owner || (!hasSelf && !duplicate && !storedTarget))) ||
			(id === owner && keepSelf)
		)
			return SELF;
		const cached = resolved.get(id);
		if (cached) return cached;
		const key = `profile_user_${id}`;
		const existing = id === owner ? storedTarget : checkedTarget(id);
		if (!(hasSelf && id === owner) && !lookup.get(key) && !existing) {
			if (!fresh && id !== authorId) missing.add(key);
			stubs.set(key, id);
		}
		if (id !== localOwner && !(same && id === owner)) foreignProfiles.add(key);
		resolved.set(id, key);
		return key;
	}
	const conversation = scratch.prepare(
		"select account from conversations where id=?",
	);
	const orphanChat = scratch.prepare("select 1 from orphan_chats where id=?");
	const orphanLink = db.prepare(
		"select 1 from link_occurrences where source_kind='dm' and source_id=? limit 1",
	);
	if (
		!fresh &&
		scratch
			.prepare("select 1 from input where name='dm_conversations' limit 1")
			.get()
	) {
		const remember = scratch.prepare(
			"insert or ignore into orphan_chats values(?)",
		);
		for (const { id } of db
			.prepare(`select l.conversation_id id from link_occurrences l
			left join dm_conversations c on c.id=l.conversation_id
			where l.source_kind='dm' and l.conversation_id is not null and c.id is null`)
			.iterate() as Iterable<{ id: string }>)
			remember.run(id);
	}
	const orphanDm = db.prepare(
		"select 1 from dm_messages where conversation_id=? limit 1",
	);
	const orphanEvent = scratch.prepare("select 1 from orphan_events where id=?");
	if (
		!fresh &&
		scratch
			.prepare("select 1 from input where name='follow_snapshots' limit 1")
			.get()
	) {
		const remember = scratch.prepare(
			"insert or ignore into orphan_events values(?)",
		);
		for (const { id } of db
			.prepare(
				`select e.snapshot_id id from follow_events e left join follow_snapshots s on s.id=e.snapshot_id where e.snapshot_id is not null and s.id is null`,
			)
			.iterate() as Iterable<{ id: string }>)
			remember.run(id);
	}
	const orphanMember = db.prepare(
		"select 1 from follow_snapshot_members where snapshot_id=? limit 1",
	);
	const rememberConversation = scratch.prepare(
		"insert into conversations values(?,?)",
	);
	const foldedAuthors = new Map<string, string>();
	for (const [id, aliases] of organizations)
		for (const key of aliases) foldedAuthors.set(key, id);
	const rememberTweet = scratch.prepare(
		"insert or ignore into author_claims values(?,?)",
	);
	const existingTweet = db.prepare(
		"select author_profile_id from tweets where id=?",
	);
	const storedEdit =
		db.prepare(`select 1 from tweet_revision_edges where older_revision_id=? or newer_revision_id=?
		union all select 1 from tweet_revisions where (root_tweet_id=? or revision_id=?) and root_tweet_id<>revision_id limit 1`);
	function incomingId(key: string) {
		if (key === SELF) return owner;
		const id = canonical(key);
		if (id) {
			if (!fresh && !checkedIds.has(id)) checkedTarget(id);
			return id;
		}
		const evidence = lookup.get(key) as
			| { owner: string | null; raw: string }
			| undefined;
		if (
			evidence?.owner &&
			profileRawIdentityVetoesExternalUserId(evidence.raw, evidence.owner)
		)
			return undefined;
		return evidence?.owner;
	}
	function storedOwner(key: string) {
		if (key === SELF) return localOwner;
		if (key === target) return owner; // Already validated by checkedTarget.
		const id = canonical(key);
		const evidence = storedIdentity(db, id, key);
		if (evidence.conflict)
			refuse("disputed stored identity for a shared reference");
		return id ?? evidence.id;
	}
	const memberLookups = new Map([
		["x_list_members", ["account_id", "list_id", "profile_id"]],
		["follow_snapshot_members", ["snapshot_id", "profile_id"]],
		["follow_edges", ["account_id", "direction", "profile_id"]],
		["follow_events", ["id"]],
	] as const);
	const memberQueries = new Map<
		string,
		{ keys: readonly string[]; statement: ReturnType<Database["prepare"]> }
	>();
	for (const [table, columns] of memberLookups)
		memberQueries.set(table, {
			keys: columns,
			statement: db.prepare(
				`select profile_id,external_user_id from ${table} where ${columns.map((k) => k + "=?").join(" and ")}`,
			),
		});
	const differentRaw = db.prepare(
		"select 1 from profile_snapshots where profile_id=? and snapshot_hash=? and raw_json is not ?",
	);
	const rememberSnapshot = scratch.prepare(
		"insert or ignore into incoming_snapshots values(?,?,?)",
	);
	const snapshotParent = scratch.prepare(
		"select account from incoming_snapshots where id=?",
	);
	const rememberDm = scratch.prepare("insert into incoming_dms values(?,?,?)");
	const dm = scratch.prepare(
		"select conversation,direction from incoming_dms where id=?",
	);
	const list = db.prepare(
		"select owner_profile_id,owner_external_user_id from x_lists where account_id=? and list_id=?",
	);
	const link = db.prepare(
		"select account_id,conversation_id,direction from link_occurrences where source_kind=? and source_id=? and source_position=? and short_url=?",
	);
	// Unidentified contacts can survive an unchanged sync, but they can
	// never acquire a new reference by matching an archive-local key.
	const priorRows = new Map<
		string,
		{ keys: string[]; statement: ReturnType<Database["prepare"]> }
	>();
	function unchangedReference(
		name: string,
		row: Row,
		column: string,
		key: string,
	) {
		if (!same || !lookup.get(key)) return false;
		let query = priorRows.get(name);
		if (!query) {
			const info = db.prepare(`pragma table_info(${name})`).all() as {
				name: string;
				pk: number;
			}[];
			const keys = info.filter((c) => c.pk).map((c) => c.name);
			if (!keys.length) return false;
			query = {
				keys,
				statement: db.prepare(
					`select * from ${name} where ${keys.map((k) => k + "=?").join(" and ")} limit 1`,
				),
			};
			priorRows.set(name, query);
		}
		const prior = query.statement.get(
			...query.keys.map((k) => row[k] ?? null),
		) as Row | undefined;
		return !!prior && prior[column] === row[column];
	}
	function translate(name: string, row: Row): Row | null {
		if (name === "accounts") return keys.get(String(row.id))!.account;
		const account = keys.get(String(row.account_id));
		if (row.account_id != null) {
			if (!account && !fresh) refuse(`unverified account key in ${name}`);
			if (account) row.account_id = account.key;
		}
		if (name === "link_occurrences") {
			// A shared tweet URL has a single slot, independent of the account.
			const prior = link.get(
				String(row.source_kind),
				String(row.source_id),
				Number(row.source_position),
				String(row.short_url),
			) as Row | undefined;
			if (row.source_kind === "dm") {
				const parent = conversation.get(String(row.conversation_id)) as
					| { account: string }
					| undefined;
				const message = dm.get(String(row.source_id)) as Row | undefined;
				if (
					!fresh &&
					(!parent || parent.account !== row.account_id || !message)
				)
					refuse("unverified DM link account or message");
				if (
					(message &&
						(message.direction !== row.direction ||
							message.conversation !== row.conversation_id)) ||
					(prior &&
						(prior.direction !== row.direction ||
							prior.conversation_id !== row.conversation_id))
				)
					refuse("conflicting DM link direction or conversation");
			}
			if (prior?.account_id != null && prior.account_id !== row.account_id) {
				if (row.source_kind === "dm") refuse("conflicting DM link account");
				return null;
			}
		}
		if (name === "follow_snapshots" && typeof row.id === "string") {
			if (!account && !fresh) refuse("unverified follow snapshot account");
			const translated = snapshots.get(row.id) ?? row.id;
			if (
				!rememberSnapshot.run(row.id, String(row.account_id), translated)
					.changes
			)
				refuse("duplicate incoming follow snapshot after account mapping");
			row.id = translated;
		}
		if (typeof row.snapshot_id === "string") {
			const parent = snapshotParent.get(row.snapshot_id) as
				| { account: string }
				| undefined;
			if (
				!fresh &&
				(!parent ||
					(row.account_id != null && row.account_id !== parent.account))
			)
				refuse("missing or conflicting incoming follow snapshot");
			row.snapshot_id = snapshots.get(row.snapshot_id) ?? row.snapshot_id;
		}
		if (["follow_snapshots", "follow_events", "tweet_actions"].includes(name)) {
			const prior = db
				.prepare(`select account_id from ${name} where id=?`)
				.get(String(row.id)) as Row | undefined;
			if (
				!prior &&
				name === "follow_snapshots" &&
				(orphanMember.get(String(row.id)) || orphanEvent.get(String(row.id)))
			)
				refuse(
					"the incoming follow snapshot would claim orphaned local members or events",
				);
			if (prior && prior.account_id !== row.account_id)
				refuse(`conflicting account reference in ${name}`);
		}
		if (name === "profiles") {
			const id = String(row.id);
			if (id === SELF) {
				if (owner && profileIdentityHasConflict(row.raw_json, owner))
					refuse("disputed profile_me identity");
				row.id = alias();
			}
			const key = String(row.id);
			const prior = profile.get(key) as { raw_json: string } | undefined;
			const external = incomingId(key) ?? rawId(row.raw_json);
			if (
				prior &&
				!same &&
				owner &&
				!localSelf &&
				!localOwner &&
				!defaultId &&
				canonical(key) &&
				key !== target
			)
				refuse("updating this contact requires a proven destination owner");
			if (external && !canonical(key) && key !== SELF) checkedTarget(external);
			if (
				external &&
				!canonical(key) &&
				key !== SELF &&
				protectedProfiles.has(`profile_user_${external}`) &&
				profile.get(`profile_user_${external}`)
			)
				refuse("a legacy profile would overwrite the local self");
			if (!prior && !fresh && !canonical(key) && key !== SELF) {
				missing.add(key);
				if (missing.size >= 400) checkMissingProfiles();
			}
			const legacy = !canonical(key) && key !== SELF;
			const standalone = legacy && !accounts.length && !owner && !hasSelf;
			if (legacy && prior) {
				const previous = storedIdentity(db, external, key);
				const historyOnly =
					external &&
					!rawId(row.raw_json) &&
					previous.id === external &&
					!previous.conflict &&
					incomingId(key) === external;
				if (
					historyOnly ||
					(profilesOnly && (!external || previous.conflict)) ||
					(same && !external && !previous.id && !previous.conflict)
				) {
					const stored = db
						.prepare("select * from profiles where id=?")
						.get(key) as Row;
					const unchanged = Object.keys(row).every(
						(k) =>
							row[k] === stored[k] ||
							(k === "handle" &&
								String(stored.handle).startsWith("birdclaw_stale_")),
					);
					if (unchanged) return null;
				}
				if (
					!external ||
					(!same && !standalone) ||
					previous.conflict ||
					previous.id !== external
				)
					refuse("unproven shared legacy profile");
			}
			if (
				legacy &&
				prior &&
				external &&
				!profileRawIdentityVetoesExternalUserId(
					String(row.raw_json ?? "{}"),
					external,
				)
			)
				foldedAuthors.set(key, external);
			// A standalone contact with a veto can be retained separately,
			// provided it does not acquire any existing destination references.
			if (
				!standalone &&
				external &&
				(profileRawIdentityVetoesExternalUserId(
					String(row.raw_json ?? "{}"),
					external,
				) ||
					(prior &&
						profileRawIdentityVetoesExternalUserId(prior.raw_json, external)))
			)
				refuse("conflicting profile identities");
			if (
				id === omit ||
				(prior &&
					protectedProfiles.has(key) &&
					!(refreshId && id === `profile_user_${refreshId}`))
			)
				return null;
			if (
				!fresh &&
				external &&
				foreignProfiles.has(`profile_user_${external}`) &&
				!canonical(key)
			)
				refuse(
					"a foreign legacy alias would rekey unproven destination references",
				);
		}
		let preserved: string | undefined;
		function preserveLocalKey(prior: Row | undefined, column: string) {
			if (!prior) return;
			const before = String(prior[column]);
			const incoming = String(row[column]);
			if (
				protectedProfiles.has(before) ||
				(canonical(before) && !canonical(incoming) && profile.get(before)) ||
				(before === SELF && localSelf && !rekeysSelf) ||
				(canonical(incoming) &&
					!lookup.get(incoming) &&
					!profile.get(incoming) &&
					profile.get(before))
			) {
				row[column] = prior[column]!;
				preserved = column;
			}
		}
		if (name === "dm_conversations") {
			const prior = db
				.prepare(
					"select account_id,participant_profile_id from dm_conversations where id=?",
				)
				.get(String(row.id)) as Row | undefined;
			if (
				!prior &&
				(orphanDm.get(String(row.id)) || orphanChat.get(String(row.id)))
			)
				refuse(
					"the incoming DM conversation would claim orphaned local messages",
				);
			if (prior && prior.account_id !== row.account_id)
				refuse("the DM conversation belongs to another account");
			const participant = String(row.participant_profile_id);
			if (
				prior &&
				(participant === SELF || participant !== prior.participant_profile_id)
			) {
				const id = incomingId(participant);
				if (!id || id !== storedOwner(String(prior.participant_profile_id)))
					refuse("conflicting DM participant");
			}
			preserveLocalKey(prior, "participant_profile_id");
			rememberConversation.run(String(row.id), String(row.account_id));
		}
		let scoped: string | undefined;
		if (name === "dm_messages") {
			if (dm.get(String(row.id))) refuse("duplicate DM message");
			rememberDm.run(
				String(row.id),
				String(row.conversation_id),
				String(row.direction),
			);
			const parent = conversation.get(String(row.conversation_id)) as
				| { account: string }
				| undefined;
			if (!parent && !fresh) refuse("missing DM conversation");
			const prior = db
				.prepare(
					"select conversation_id,direction,sender_profile_id from dm_messages where id=?",
				)
				.get(String(row.id)) as Row | undefined;
			if (
				prior &&
				(prior.conversation_id !== row.conversation_id ||
					prior.direction !== row.direction)
			)
				refuse("conflicting DM direction or conversation");
			if (!prior && orphanLink.get(String(row.id)))
				refuse("a DM message would claim orphaned local links");
			const senderKey = String(row.sender_profile_id);
			const accountOwner = parent ? accountIds.get(parent.account) : undefined;
			const sourceId =
				incomingId(senderKey) ??
				(senderKey === SELF && row.direction === "outbound"
					? accountOwner
					: undefined);
			if (
				prior &&
				(senderKey === SELF || prior.sender_profile_id !== senderKey) &&
				(!sourceId || storedOwner(String(prior.sender_profile_id)) !== sourceId)
			)
				refuse("conflicting DM sender");
			if (row.direction === "inbound" && sourceId && sourceId === accountOwner)
				refuse("inbound DM sender is the receiving account");
			if (row.direction === "outbound" && parent) {
				scoped = accountOwner;
				if (accountOwner && (sourceId ? accountOwner !== sourceId : !fresh))
					refuse("outbound DM sender disagrees with the account");
			}
			preserveLocalKey(prior, "sender_profile_id");
		}
		if (name === "tweets") {
			const incoming = String(row.author_profile_id);
			const proposed = incomingId(incoming);
			if (proposed) rememberTweet.run(String(row.id), proposed);
			const prior = existingTweet.get(String(row.id)) as
				| { author_profile_id: string }
				| undefined;
			if (
				!proposed &&
				!prior &&
				!fresh &&
				storedEdit.get(...Array(4).fill(String(row.id)))
			)
				refuse("unproven tweet author for a stored edit");
			if (
				prior &&
				(incoming === SELF ||
					prior.author_profile_id === SELF ||
					incoming !== prior.author_profile_id)
			) {
				const incomingOwner = incomingId(incoming);
				const original = storedOwner(prior.author_profile_id);
				if (!incomingOwner || original !== incomingOwner)
					refuse("a stored tweet has a different or unproven author");
				preserveLocalKey(prior, "author_profile_id");
			}
		}
		if (name === "profile_snapshots" && row.profile_id !== SELF) {
			const id = incomingId(String(row.profile_id));
			if (
				id &&
				profileRawIdentityVetoesExternalUserId(String(row.raw_json ?? "{}"), id)
			)
				refuse("disputed profile snapshot identity");
		}
		if (
			name === "profile_snapshots" &&
			row.profile_id === SELF &&
			owner &&
			profileIdentityHasConflict(row.raw_json, owner)
		)
			refuse("disputed profile_me identity in a snapshot");
		const wasSelf = row.profile_id === SELF;
		const metadataKey =
			name === "ai_scores" && row.entity_kind === "profile"
				? "entity_id"
				: name === "fxtwitter_observations" && row.item_kind === "profile"
					? "item_id"
					: undefined;
		for (const column of Object.keys(row)) {
			if (!column.endsWith("profile_id") && column !== metadataKey) continue;
			if (column === preserved) continue;
			const explicit =
				column === "owner_profile_id"
					? numeric(row.owner_external_user_id)
					: column === "profile_id"
						? numeric(row.external_user_id)
						: undefined;
			if (row[column] === SELF)
				row[column] =
					column === metadataKey && folding ? target! : alias(explicit, scoped);
			else if (typeof row[column] === "string" && row[column]) {
				const key = String(row[column]);
				const proven = incomingId(key);
				if (explicit && proven !== explicit)
					refuse(`disputed profile identity in ${name}`);
				if (
					!proven &&
					!fresh &&
					(metadataKey ||
						(profile.get(key) && !unchangedReference(name, row, column, key)))
				)
					refuse(`unproven shared legacy profile reference in ${name}`);
			}
		}
		// Active bio and affiliation records describe the live subject. A
		// foreign observation must not invalidate the bio we just protected.
		const subject =
			name === "profile_bio_entities"
				? row.profile_id
				: name === "profile_affiliations"
					? row.subject_profile_id
					: undefined;
		if (
			typeof subject === "string" &&
			protectedProfiles.has(subject) &&
			profile.get(subject)
		)
			return null;
		const member = memberQueries.get(name);
		if (member && !fresh) {
			const currentMember = (key: unknown) =>
				member.statement.get(
					...member.keys.map((k) =>
						k === "profile_id" ? key : (row[k] ?? null),
					),
				) as Row | undefined;
			let prior = currentMember(row.profile_id);
			if (
				localSelf &&
				localOwner &&
				!rekeysSelf &&
				member.keys.includes("profile_id")
			) {
				const localKey = `profile_user_${localOwner}`;
				const otherKey =
					row.profile_id === localKey
						? SELF
						: row.profile_id === SELF
							? localKey
							: undefined;
				const other = otherKey && currentMember(otherKey);
				if (other) {
					if (prior) refuse(`ambiguous self membership in ${name}`);
					row.profile_id = otherKey!;
					prior = other;
				}
			}
			if (prior) {
				const before = storedOwner(String(prior.profile_id));
				const after =
					row.profile_id === SELF
						? (localOwner ?? owner)
						: incomingId(String(row.profile_id));
				const oldId = numeric(prior.external_user_id);
				const newId = numeric(row.external_user_id);
				if (
					prior.profile_id !== row.profile_id &&
					(!(before ?? oldId) || !(after ?? newId))
				)
					refuse(`unproven profile change in ${name}`);
				if (oldId && row.external_user_id && !newId)
					refuse(`invalid replacement for a stored numeric ID in ${name}`);
				const ids = new Set([oldId, newId, before, after].filter(Boolean));
				if (ids.size > 1) refuse(`conflicting stored numeric ID in ${name}`);
				if (name === "follow_events") preserveLocalKey(prior, "profile_id");
			}
		}
		if (name === "x_lists") {
			// The two owner columns coalesce independently in the upsert.
			// Validate their combined evidence, including any retained value.
			const prior = list.get(String(row.account_id), String(row.list_id)) as
				| Row
				| undefined;
			// The List codec coalesces NULL, so blanks must not replace known IDs.
			for (const column of ["owner_profile_id", "owner_external_user_id"]) {
				const value = row[column];
				if (typeof value === "string" && !value.trim()) row[column] = null;
			}
			if (
				numeric(prior?.owner_external_user_id) &&
				row.owner_external_user_id != null &&
				!numeric(row.owner_external_user_id)
			)
				refuse("invalid replacement List owner ID");
			const retainedKey = row.owner_profile_id ?? prior?.owner_profile_id;
			const retainedId = numeric(
				row.owner_external_user_id ?? prior?.owner_external_user_id,
			);
			const oldId = prior?.owner_profile_id
				? storedOwner(String(prior.owner_profile_id))
				: undefined;
			const newId =
				row.owner_profile_id === SELF
					? (localOwner ?? owner)
					: row.owner_profile_id
						? incomingId(String(row.owner_profile_id))
						: undefined;
			const effective = row.owner_profile_id != null ? newId : oldId;
			if (retainedId && retainedKey && effective !== retainedId)
				refuse("unproven retained List owner");
			if (
				prior?.owner_profile_id &&
				row.owner_profile_id &&
				prior.owner_profile_id !== row.owner_profile_id &&
				(!oldId || !newId)
			)
				refuse("unproven change of List owner");
			const owners = new Set(
				[
					numeric(prior?.owner_external_user_id),
					numeric(row.owner_external_user_id),
					oldId,
					newId,
				].filter(Boolean),
			);
			if (owners.size > 1) refuse("conflicting List owner IDs");
			preserveLocalKey(prior, "owner_profile_id");
		}
		if (name === "profile_snapshots") {
			const unproven: string[] = [];
			const snapshotId = canonical(row.profile_id);
			const selfSnapshot =
				wasSelf ||
				protectedProfiles.has(String(row.profile_id)) ||
				Boolean(
					snapshotId && (snapshotId === authorId || snapshotId === localOwner),
				);
			remapBackupSnapshot(
				row,
				(key) => {
					if (key === SELF) return alias();
					if (!fresh && !incomingId(key) && profile.get(key))
						unproven.push(key);
					return key;
				},
				(wasSelf && row.profile_id !== SELF) ||
					(!fresh &&
						selfSnapshot &&
						Boolean(
							differentRaw.get(
								String(row.profile_id),
								String(row.snapshot_hash),
								String(row.raw_json ?? "{}"),
							),
						)),
			);
			for (const key of unproven)
				if (!unchangedReference(name, row, "affiliations_json", key))
					refuse("unproven organization in profile snapshot");
		}
		return row;
	}
	const record = scratch.prepare("insert into changes values(?,?)");
	// Translate scoped references first so even a List-only owner is known
	// before checking whether a shared legacy profile could fold into it.
	const ordered = [...BACKUP_TABLE_CODECS].sort(
		(a, b) =>
			Number(a.name === "profiles") - Number(b.name === "profiles") ||
			a.merge.order - b.merge.order,
	);
	for (const { name, merge } of ordered) {
		if (
			!["profiles", "accounts", "ai_scores", "fxtwitter_observations"].includes(
				name,
			) &&
			!merge.columns.some(
				(column) => column === "account_id" || column.endsWith("profile_id"),
			)
		)
			continue;
		for (const { k, payload } of scratch
			.prepare("select rowid k,payload from input where name=? order by rowid")
			.iterate(name) as Iterable<{ k: number; payload: string }>) {
			const result = translate(name, JSON.parse(payload));
			const next = result ? JSON.stringify(result) : null;
			if (next !== payload) record.run(k, next);
		}
	}
	checkMissingProfiles();
	// A collector ID is never an author. A retained payload for the exact
	// tweet can veto a proposed self link but cannot establish an alias.
	if (rekeysSelf && foldOwner) foldedAuthors.set(SELF, foldOwner);
	if (
		authorId &&
		!storedTarget &&
		(hasSelf ||
			stubs.has(`profile_user_${authorId}`) ||
			lookup.get(`profile_user_${authorId}`))
	)
		foldedAuthors.set(`profile_user_${authorId}`, authorId);
	for (const [id, key] of resolved)
		if (!fresh && !profile.get(key)) foldedAuthors.set(key, id);
	// Supplying any missing numeric profile can turn an unresolved local
	// author key into an attribution, even without an incoming tweet.
	if (
		!fresh &&
		scratch.prepare("select 1 from incoming_profiles limit 1").get()
	) {
		const supplied = scratch.prepare(
			"select 1 from incoming_profiles where owner=? limit 1",
		);
		for (const row of db
			.prepare(`select t.id,t.author_profile_id author from tweets t
			left join profiles p on p.id=t.author_profile_id
			where p.id is null and t.author_profile_id glob 'profile_user_[0-9]*'`)
			.iterate() as Iterable<{ id: string; author: string }>) {
			const id = canonical(row.author);
			if (id && supplied.get(id)) rememberTweet.run(row.id, id);
		}
	}
	if (foldedAuthors.size) {
		for (const { id, author } of db
			.prepare("select id,author_profile_id author from tweets")
			.iterate() as Iterable<{ id: string; author: string }>) {
			const expected = foldedAuthors.get(author);
			if (expected) rememberTweet.run(id, expected);
		}
	}
	// An edit has its own tweet ID, but shares the original author.
	// Expand both directions, including chains with a missing root body.
	scratch.exec(`create table edit_links(a text,b text, primary key(a,b)) without rowid;
			insert or ignore into edit_links
				select json_extract(payload,'$.root_tweet_id'), json_extract(payload,'$.revision_id')
				from input where name in ('tweet_revisions','retained_revisions') and
				json_extract(payload,'$.root_tweet_id') <> json_extract(payload,'$.revision_id');
			insert or ignore into edit_links
				select json_extract(payload,'$.older_revision_id'), json_extract(payload,'$.newer_revision_id')
				from input where name='tweet_revision_edges';`);
	const linkEdit = scratch.prepare(
		"insert or ignore into edit_links values(?,?)",
	);
	for (const { root, edit } of db
		.prepare(`select root_tweet_id root,revision_id edit from tweet_revisions where root_tweet_id<>revision_id
			union all select older_revision_id,newer_revision_id from tweet_revision_edges`)
		.iterate() as Iterable<{ root: string; edit: string }>)
		linkEdit.run(root, edit);
	scratch.exec("insert or ignore into edit_links select b,a from edit_links");
	// A payload can contradict an edit link even when neither tweet body
	// survives. Compare only evidence that names its own exact tweet ID.
	const evidenceSql = `select id,cast(json_extract(p,'$.author_id') as text) as author from (
		select id,case when json_valid(body) then body else '{}' end as p from bodies
	) where json_extract(p,'$.id')=id and cast(json_extract(p,'$.author_id') as text) glob '[1-9]*'
	and cast(json_extract(p,'$.author_id') as text) not glob '*[^0-9]*'`;
	const linked = scratch.prepare("select 1 from edit_links where a=? limit 1");
	const storedEvidence = db.prepare(`with bodies(id,body) as (
		select revision_id,payload_json from tweet_revisions where revision_id=?
		union all select tweet_id,raw_json from tweet_account_edges where tweet_id=?
		union all select tweet_id,raw_json from tweet_collections where tweet_id=?
	) select * from (${evidenceSql}) as evidence`);

	if (!fresh) {
		// An edit can arrive independently of the original tweet. Consult
		// only local authors for IDs actually referenced by this input.
		const touched = scratch.prepare(`with recursive refs(id) as (
			select json_extract(payload,'$.root_tweet_id') from input where name in ('tweet_revisions','retained_revisions')
			union select json_extract(payload,'$.revision_id') from input where name in ('tweet_revisions','retained_revisions')
			union select json_extract(payload,'$.older_revision_id') from input where name='tweet_revision_edges'
			union select json_extract(payload,'$.newer_revision_id') from input where name='tweet_revision_edges'
			union select json_extract(payload,'$.tweet_id') from input where name in ('tweet_account_edges','tweet_collections')
			union select b from refs join edit_links on a=refs.id
		) select id from refs where id is not null and not exists(select 1 from author_claims c where c.id=refs.id)`);
		for (const { id } of touched.iterate() as Iterable<{ id: string }>) {
			const prior = existingTweet.get(id) as
				| { author_profile_id: string }
				| undefined;
			const expected = prior && storedOwner(prior.author_profile_id);
			if (!expected && prior?.author_profile_id === SELF)
				refuse("unproven stored self author for a linked tweet");
			if (expected) rememberTweet.run(id, expected);
			else if (linked.get(id)) {
				for (const { author } of storedEvidence.iterate(
					id,
					id,
					id,
				) as Iterable<{ author: string }>)
					rememberTweet.run(id, author);
			}
		}
	}
	if (scratch.prepare("select 1 from edit_links limit 1").get()) {
		scratch.exec(`with bodies(id,body) as (
			select json_extract(payload,'$.revision_id'),json_extract(payload,'$.payload_json') from input where name in ('tweet_revisions','retained_revisions')
			union all select json_extract(payload,'$.tweet_id'),json_extract(payload,'$.raw_json') from input where name in ('tweet_account_edges','tweet_collections')
		) insert or ignore into author_claims ${evidenceSql} and id in (select a from edit_links)`);
	}
	if (scratch.prepare("select 1 from author_claims limit 1").get()) {
		scratch.exec(`with recursive edits(id,owner) as (
				select id,owner from author_claims union select b,owner from edits join edit_links on a=edits.id
			) insert or ignore into author_claims select id,owner from edits;`);
		if (
			scratch
				.prepare(
					"select 1 from author_claims group by id having count(*)>1 limit 1",
				)
				.get()
		)
			refuse("a linked tweet author conflicts with retained evidence");
		const authors =
			scratch.prepare(`select distinct json_extract(i.payload,'$.author_profile_id') author,t.owner expected from input i
			join author_claims t on t.id=json_extract(i.payload,'$.id') where i.name='tweets'`);
		for (const { author, expected } of authors.iterate() as Iterable<{
			author: string;
			expected: string;
		}>)
			if (incomingId(author) !== expected)
				refuse("a linked tweet author disagrees with the proposed profile");

		// Read the matching destination evidence in bounded batches, including
		// revisions whose bodies survived without a corresponding tweet row.
		const localAuthors = db.prepare(
			"select distinct author_profile_id author from tweets where id in (select value from json_each(?))",
		);
		const retainedConflict =
			db.prepare(`with ids(id) as (select value from json_each(?)),
			bodies(id,body) as (
				select revision_id,payload_json from tweet_revisions where revision_id in ids
				union all select tweet_id,raw_json from tweet_account_edges where tweet_id in ids
				union all select tweet_id,raw_json from tweet_collections where tweet_id in ids
			), valid as (select id,case when json_valid(body) then body else '{}' end as p from bodies)
			select 1 from valid where json_extract(p,'$.id')=id and cast(json_extract(p,'$.author_id') as text)<>? limit 1`);
		const batch: string[] = [];
		let expectedId = "";
		function checkStoredAuthors() {
			if (!batch.length) return;
			const ids = JSON.stringify(batch);
			batch.length = 0;
			for (const { author } of localAuthors.iterate(ids) as Iterable<{
				author: string;
			}>)
				if (storedOwner(author) !== expectedId)
					refuse("a stored edit has a different tweet author");
			if (retainedConflict.get(ids, expectedId))
				refuse("a retained tweet author disagrees with the proposed profile");
		}
		if (!fresh) {
			for (const { id, expected } of scratch
				.prepare(
					"select id,owner expected from author_claims order by owner,id",
				)
				.iterate() as Iterable<{ id: string; expected: string }>) {
				if (expectedId !== expected) checkStoredAuthors();
				expectedId = expected;
				batch.push(id);
				if (batch.length >= 1024) checkStoredAuthors();
			}
			checkStoredAuthors();
		}
		for (const table of [
			"tweet_account_edges",
			"tweet_collections",
			"tweet_revisions",
			"retained_revisions",
		]) {
			const id = table.endsWith("_revisions") ? "revision_id" : "tweet_id";
			const body = table.endsWith("_revisions") ? "payload_json" : "raw_json";
			const conflict = scratch.prepare(`with candidates as (
				select t.id,t.owner,json_extract(i.payload,'$.${body}') as body from input i join author_claims t on t.id=json_extract(i.payload,'$.${id}') where i.name=?
			),valid as (select id,owner,case when json_valid(body) then body else '{}' end as p from candidates)
			select 1 from valid where json_extract(p,'$.id')=id and cast(json_extract(p,'$.author_id') as text)<>owner limit 1`);
			if (conflict.get(table))
				refuse("a retained tweet author disagrees with the proposed profile");
		}
	}
	scratch.exec(`delete from input where rowid in (select k from changes where payload is null);
		update input set payload=c.payload from changes c where input.rowid=c.k and c.payload is not null;`);
	// Older exports can prove an ID without exporting a profile. Stage
	// the usual numeric stub so the translated reference resolves.
	if (stubs.size) {
		const taken = scratch.prepare(
			"select 1 from input where name='profiles' and lower(json_extract(payload,'$.handle'))=? limit 1",
		);
		const insert = scratch.prepare(
			"insert into input(name,payload) values('profiles',?)",
		);
		for (const [key, id] of stubs) {
			const handle = allocateReservedProfileHandle(db, key, "stub", {
				has: (name) => Boolean(taken.get(name)),
			});
			insert.run(
				JSON.stringify({
					id: key,
					handle,
					display_name: handle,
					bio: "",
					followers_count: 0,
					following_count: 0,
					avatar_hue: 0,
					raw_json: JSON.stringify({ id }),
					created_at: new Date(0).toISOString(),
				}),
			);
		}
	}
	// Ordinary same-owner reconciliation can retire the local alias after
	// import. Only move local metadata if that fold actually happened.
	function finishSelfFold() {
		if (fresh && owner && (!mappedDefault || accounts.length > 1))
			rememberBackupOwner(db, owner);
		if (!keepSelf && sourceSelf && owner)
			preserveBackupSelfState(db, owner, sourceSelf);
		if (
			!localSelf ||
			!localOwner ||
			(!same && !canonicalOnly) ||
			profile.get(SELF)
		)
			return;
		const canonicalId = `profile_user_${localOwner}`;
		if (!profile.get(canonicalId)) refuse("missing canonical self after fold");
		rememberBackupOwner(db, localOwner);
		for (const { name, merge } of BACKUP_TABLE_CODECS) {
			if (name !== "ai_scores" && name !== "fxtwitter_observations") continue;
			const prefix = name === "ai_scores" ? "entity" : "item";
			const where = `${prefix}_kind='profile' and ${prefix}_id=?`;
			// Move distinct keys directly, then coalesce collisions with the
			// ordinary codec before retiring the duplicate alias keys.
			db.prepare(
				`update or ignore ${name} set ${prefix}_id=? where ${where}`,
			).run(canonicalId, SELF);
			const upsert = db.prepare(merge.sql);
			const duplicates = db
				.prepare(`select * from ${name} where ${where}`)
				.all(SELF) as Row[];
			for (const row of duplicates) {
				row[`${prefix}_id`] = canonicalId;
				upsert.run(...merge.columns.map((k) => row[k] ?? null));
			}
			if (duplicates.length)
				db.prepare(`delete from ${name} where ${where}`).run(SELF);
		}
	}
	const foreignImport =
		!fresh &&
		!same &&
		Boolean(owner || hasSelf || accounts.length || foreignProfiles.size);
	return {
		protectedProfiles,
		isForeignProfile: (id: string) => foreignImport || foreignProfiles.has(id),
		organizations,
		foldOwner,
		discoverSelf: Boolean(
			rekeysSelf && foldOwner === localOwner && !verifiedSelf,
		),
		verifiedSelf,
		finishSelfFold,
	};
}
