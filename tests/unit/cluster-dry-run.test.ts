/**
 * `--dry-run` must preview, not run, the destructive cluster subcommands
 * (`stop`, `stop --purge`, `purge`, `delete`, `install`) — #927.
 */

import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

describe("CLI behavioural: cluster --dry-run changes nothing", () => {
	let server: Server;
	let requests = 0;
	let baseUrl: string;
	let cacheDir: string;
	const version = "8.10.13";

	before(async () => {
		server = createServer((_req, res) => {
			requests++;
			res.writeHead(404);
			res.end();
		});
		baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/c8run/`;
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-"));
		mkdirSync(join(cacheDir, `c8run-${version}`, "camunda-data"), {
			recursive: true,
		});
		mkdirSync(
			join(cacheDir, `c8run-${version}`, `camunda-zeebe-${version}`, "data"),
			{ recursive: true },
		);
	});

	after(() => {
		server.close();
		rmSync(cacheDir, { recursive: true, force: true });
	});

	const cases: string[][] = [
		["purge", version],
		["delete", version],
		["install", version],
		["stop", version],
		["stop", version, "--purge"],
	];

	for (const args of cases) {
		for (const position of ["before", "after"] as const) {
			test(`cluster ${args.join(" ")} (--dry-run ${position})`, async () => {
				const argv =
					position === "before"
						? ["--dry-run", "cluster", ...args]
						: ["cluster", ...args, "--dry-run"];
				const result = await c8WithEnv(
					{ C8RUN_CACHE_DIR: cacheDir, C8CTL_C8RUN_DOWNLOAD_URL: baseUrl },
					...argv,
				);
				assert.strictEqual(result.status, 0, result.stderr);
				const line = result.stdout
					.split("\n")
					.find((l) => l.includes('"dryRun"'));
				assert.ok(line, `expected preview, got:\n${result.stdout}`);
				const preview = JSON.parse(line);
				assert.strictEqual(preview.dryRun, true);
				assert.strictEqual(preview.command, `cluster ${args[0]}`);
				assert.strictEqual(preview.version, version);
				if (args[0] === "stop") {
					assert.strictEqual(preview.purge, args.includes("--purge"));
				}
				assert.ok(
					existsSync(join(cacheDir, `c8run-${version}`, "camunda-data")),
				);
				assert.ok(
					existsSync(
						join(
							cacheDir,
							`c8run-${version}`,
							`camunda-zeebe-${version}`,
							"data",
						),
					),
				);
				assert.strictEqual(requests, 0, "must not contact the download server");
			});
		}
	}
});
