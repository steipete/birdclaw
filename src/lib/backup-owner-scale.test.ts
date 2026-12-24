// @vitest-environment node
import { it, expect } from "vitest";
import {
	useTestHome,
	insertTestAccount,
	insertTestProfile,
	insertTestTweet,
} from "../test/test-home";
import { exportBackup, importBackup } from "./backup";
const home = useTestHome({ seedDemoData: false });
// Use the larger fixture locally to time imports without inflating every CI run.
const large = process.env.BIRDCLAW_TEST_LARGE_ARCHIVE === "1";
const size = large ? 100_000 : 2_500;
it(
	"maps a shared account across multiple tweet and collection batches",
	async () => {
		const source = home();
		const repoPath = source.makeTempDir();
		insertTestAccount(source.db, {
			id: "primary",
			handle: "@foreign",
			externalUserId: "22",
		});
		insertTestProfile(source.db, {
			id: "profile_me",
			handle: "foreign",
			rawJson: "{}",
		});
		source.db
			.exec(`with recursive ids(x) as (values(1) union all select x+1 from ids where x<${size})
 insert into tweets(id,author_profile_id,text,created_at) select cast(x as text),'profile_me','Synthetic archive tweet with independent numeric attribution '||x,'2025-01-01T00:00:00Z' from ids;
 insert into tweet_account_edges(account_id,tweet_id,kind,first_seen_at,last_seen_at,seen_count,source,raw_json,updated_at) select 'primary',id,'home','2025','2025',1,'test',json_object('id',id,'author_id','22'),'2025' from tweets;
 insert into tweet_collections(account_id,tweet_id,kind,source,raw_json,updated_at) select 'primary',id,'likes','test','{}','2025' from tweets where rowid%5=0;`);
		const { manifest } = await exportBackup({ db: source.db, repoPath });
		const { db } = home().switchHome();
		insertTestAccount(db, {
			id: "primary",
			handle: "@mine",
			externalUserId: "11",
		});
		insertTestProfile(db, {
			id: "profile_me",
			handle: "mine",
			rawJson: '{"id":"11"}',
		});
		insertTestTweet(db, { id: "local", authorProfileId: "profile_me" });
		const start = performance.now();
		const first = await importBackup({ db, repoPath });
		const merged = performance.now();
		expect(
			db
				.prepare(
					"select count(*) n from tweets where author_profile_id='profile_user_22'",
				)
				.get(),
		).toEqual({ n: size });
		expect(
			db
				.prepare(
					"select count(*) n from tweet_account_edges where account_id<>'primary'",
				)
				.get(),
		).toEqual({ n: size });
		expect(
			db
				.prepare(
					"select count(*) n from tweet_collections where account_id<>'primary'",
				)
				.get(),
		).toEqual({ n: size / 5 });
		expect(
			db.prepare("select author_profile_id from tweets where id='local'").get(),
		).toEqual({ author_profile_id: "profile_me" });
		const second = await importBackup({ db, repoPath });
		if (large)
			process.stdout.write(
				"SCALE " +
					JSON.stringify({
						bytes: manifest.files.reduce((n, f) => n + f.bytes, 0),
						importSeconds: (merged - start) / 1000,
						replaySeconds: (performance.now() - merged) / 1000,
						rss: process.memoryUsage().rss,
					}) +
					"\n",
			);
		expect(second.fingerprint).toEqual(first.fingerprint);
	},
	large ? 600_000 : 30_000,
);
