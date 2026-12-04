import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export async function smokeDiscussResume({ directory, runCli }) {
	if (process.platform === "win32")
		return { skipped: "POSIX executable fixture" };
	const bin = path.join(directory, "bin");
	const home = path.join(directory, "home");
	const log = path.join(directory, "requests.jsonl");
	await mkdir(bin, { recursive: true });
	await mkdir(home, { recursive: true });
	await writeFile(path.join(bin, "xurl"), `#!${process.execPath}\n${fixture}`, {
		mode: 0o755,
	});
	const env = {
		PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter),
		HOME: home,
		BIRDCLAW_HOME: home,
		BIRDCLAW_CONFIG: path.join(home, "config.json"),
		BIRDCLAW_BACKUP_AUTO_SYNC: "0",
		BIRDCLAW_XURL_RETRY_BASE_MS: "0",
		RESUME_FIXTURE_LOG: log,
		DO_NOT_TRACK: "1",
	};
	const run = (args) => runCli(["--json", ...args], env);
	const refuse = async (args, expected) => {
		let failure;
		try {
			await run(args);
		} catch (error) {
			failure = error;
		}
		assert.ok(failure, "expected the CLI to report failure");
		assert.match(`${failure.stdout}\n${failure.stderr}`, expected);
	};
	const tokens = async () =>
		(await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
	await run(["init", "--demo"]);
	const discuss = [
		"discuss",
		"resumeproof",
		"--mode",
		"xurl",
		"--limit",
		"100",
	];
	await refuse(
		[...discuss, "--max-pages", "2"],
		/pagination-token resume-next/,
	);
	assert.deepEqual(await tokens(), [null, "resume-next"]);
	await refuse(
		[...discuss, "--max-pages", "2", "--pagination-token", "resume-next"],
		/pagination-token resume-last/,
	);
	assert.deepEqual(await tokens(), [
		null,
		"resume-next",
		"resume-next",
		"resume-last",
	]);
	for (const id of ["2999999999999999901", "2999999999999999902"]) {
		const { stdout } = await run(["show", "tweet", id]);
		assert.equal(JSON.parse(stdout).id, id);
	}

	// A missing key stops at the model boundary after successful local caching.
	// No model request or paid X request can leave this isolated process fixture.
	const head = [...discuss, "--max-pages", "1"];
	const resumed = [...head, "--pagination-token", "resume-next"];
	await refuse(head, /OPENAI_API_KEY/);
	await refuse(resumed, /OPENAI_API_KEY/);
	assert.deepEqual((await tokens()).slice(-2), [null, "resume-next"]);
	const count = (await tokens()).length;
	await refuse(head, /OPENAI_API_KEY/);
	await refuse(resumed, /OPENAI_API_KEY/);
	assert.equal((await tokens()).length, count);
	return {
		retainedTweets: 2,
		searchRequests: count,
		resumedAtFailedPage: true,
		headAndResumeCacheSeparated: true,
	};
}

const fixture = String.raw`
import { appendFileSync } from "node:fs";
const args=process.argv.slice(2);
const out=value=>console.log(JSON.stringify(value));
const user={id:"25401953",username:"steipete",name:"Synthetic account"};
if(args.includes("version")){console.log("xurl synthetic");process.exit(0);}
if(args.includes("auth")&&args.includes("status")){console.log("oauth2: steipete");process.exit(0);}
if(args.includes("whoami")){out({data:user});process.exit(0);}
const endpoint=args.find(value=>value.startsWith("/2/"));
if(!endpoint)throw new Error("Unexpected synthetic invocation");
const url=new URL(endpoint,"https://api.x.com");
if(url.pathname!=="/2/tweets/search/recent")throw new Error("Unexpected synthetic endpoint");
const token=url.searchParams.get("pagination_token");
appendFileSync(process.env.RESUME_FIXTURE_LOG,JSON.stringify(token)+"\n");
const count=JSON.parse("["+(await import("node:fs")).readFileSync(process.env.RESUME_FIXTURE_LOG,"utf8").trim().split("\n").join(",")+"]").length;
if((token==="resume-next"&&count===2)||token==="resume-last"){
 console.error("HTTP 402 synthetic credits exhausted");process.exit(1);
}
const second=token==="resume-next";
if(token&&!second)throw new Error("Unexpected synthetic cursor");
const id=second?"2999999999999999902":"2999999999999999901";
out({data:[{id,author_id:user.id,text:"resumeproof "+(second?"second":"first"),created_at:"2026-01-01T00:00:00Z",conversation_id:id,entities:{}}],includes:{users:[user]},meta:{result_count:1,next_token:second?"resume-last":"resume-next"}});
`;
