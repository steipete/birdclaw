// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	insertTestAccount,
	insertTestProfile,
	insertTestTweet,
	useTestHome,
} from "../test/test-home";
import { getBackupDatabaseFingerprint } from "./backup";
import { upsertTweetAccountEdge } from "./tweet-account-edges";
const home = useTestHome({ seedDemoData: false });

it("runs the backup guide's tweet author audit without changing the archive", () => {
	const guide = readFileSync(
		new URL("../../docs/backup.md", import.meta.url),
		"utf8",
	);
	const query = guide.match(
		/```sql\n(WITH payloads\(tweet, body\)[\s\S]*?)\n```/u,
	)?.[1];
	if (!query) throw new Error("Missing tweet author query in the backup guide");
	const { db } = home();
	insertTestAccount(db, { id: "one", handle: "@one", externalUserId: "1" });
	insertTestProfile(db, {
		id: "profile_user_1",
		handle: "one",
		rawJson: '{"id":"1"}',
	});
	insertTestProfile(db, {
		id: "profile_user_2",
		handle: "two",
		rawJson: '{"id":"2"}',
	});
	insertTestProfile(db, {
		id: "legacy",
		handle: "prior",
		rawJson: '{"id":"2"}',
	});
	const ids = ["101", "102", "103", "104", "105", "106", "107", "108", "109"];
	for (const id of ids)
		insertTestTweet(db, {
			id,
			authorProfileId: id === "108" ? "legacy" : "profile_user_1",
		});
	function evidence(id: string, rawJson: string) {
		upsertTweetAccountEdge(db, {
			accountId: "one",
			tweetId: id,
			kind: "home",
			source: "xurl",
			seenAt: "2025-01-01T00:00:00.000Z",
			rawJson,
		});
	}
	evidence("101", '{"id":"101","author_id":"2"}');
	evidence("102", '{"id":"102","author_id":"2"}');
	db.exec(
		`insert into tweet_collections(account_id,tweet_id,kind,source,raw_json,updated_at) values ('one','102','likes','xurl','{"id":"102","author_id":"1"}','2025')`,
	);
	db.exec(
		`insert or replace into tweet_revisions(root_tweet_id,revision_id,revision_index,payload_json,source,observed_at) values('103','103',0,'{"id":"103","author_id":"2"}','xurl','2025')`,
	);
	evidence("104", '{"id":"104","author_id":"1"}');
	evidence("105", '{"id":"100","author_id":"2"}');
	evidence("106", '{"id":"106","author_id":"nonnumeric"}');
	evidence("107", "{");
	evidence("108", '{"id":"108","author_id":"2"}');
	const before = getBackupDatabaseFingerprint(db);
	db.exec("pragma query_only=on");
	try {
		expect(db.prepare(query).all()).toEqual([
			{
				id: "101",
				author_profile_id: "profile_user_1",
				distinct_authors: 1,
				payload_author: "2",
			},
			{
				id: "102",
				author_profile_id: "profile_user_1",
				distinct_authors: 2,
				payload_author: null,
			},
			{
				id: "103",
				author_profile_id: "profile_user_1",
				distinct_authors: 1,
				payload_author: "2",
			},
			{
				id: "108",
				author_profile_id: "legacy",
				distinct_authors: 1,
				payload_author: "2",
			},
		]);
	} finally {
		db.exec("pragma query_only=off");
	}
	expect(getBackupDatabaseFingerprint(db)).toEqual(before);
});
