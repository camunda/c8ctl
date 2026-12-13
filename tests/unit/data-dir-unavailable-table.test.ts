/**
 * An unusable c8ctl data directory is reported the same way wherever the CLI
 * first touches it: at startup (session/profile resolution of a plain
 * command), on profile lookup (`--profile x`) and on profile creation
 * (`add profile`). Each surface prints one stack-free line naming the path
 * and C8CTL_DATA_DIR, and in JSON output carries `code: data-dir-unavailable`.
 *
 * Reads treat a directory that does not exist as "nothing saved yet" (so
 * commands that need no state still run). A row therefore lists which
 * surfaces fail for its path; the surfaces that fail must all fail
 * identically, and the others must not mention the data directory.
 *
 * Follow-up from https://github.com/camunda/c8ctl/pull/1072
 * (https://github.com/camunda/c8ctl/issues/1083).
 */

import assert from "node:assert";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";

const isRoot = process.getuid?.() === 0;
const skipPerms = process.platform === "win32" || isRoot;

type Surface = "startup" | "profile lookup" | "profile creation";

const SURFACES: Record<Surface, string[]> = {
	// A plain command resolves the session and default profile at startup;
	// --dry-run keeps it off the network.
	startup: ["list", "process-instances", "--dry-run"],
	"profile lookup": [
		"--profile",
		"x",
		"list",
		"process-instances",
		"--dry-run",
	],
	"profile creation": [
		"add",
		"profile",
		"x",
		"--baseUrl",
		"http://localhost:8080",
	],
};

const SURFACE_ORDER: Surface[] = [
	"startup",
	"profile lookup",
	"profile creation",
];

const ROWS: {
	label: string;
	sub: string[];
	failing: Surface[];
	/** The row relies on POSIX permissions (skipped on Windows and as root). */
	perms?: boolean;
}[] = [
	{
		label: "missing and cannot be created",
		perms: true,
		sub: ["ro-parent", "data"],
		failing: ["profile creation"],
	},
	{
		label: "under a regular file",
		sub: ["afile", "data"],
		failing: ["profile creation"],
	},
	{
		label: "an existing directory that is not writable",
		perms: true,
		sub: ["ro"],
		failing: ["profile creation"],
	},
	{
		label: "not readable or writable",
		perms: true,
		sub: ["locked", "data"],
		failing: ["startup", "profile lookup", "profile creation"],
	},
];

describe("data-dir-unavailable is reported consistently", () => {
	let base: string;

	before(() => {
		base = mkdtempSync(join(tmpdir(), "c8ctl-datadir-table-"));
		writeFileSync(join(base, "afile"), "");
		if (skipPerms) return;
		mkdirSync(join(base, "ro"));
		chmodSync(join(base, "ro"), 0o500);
		mkdirSync(join(base, "ro-parent"));
		chmodSync(join(base, "ro-parent"), 0o500);
		mkdirSync(join(base, "locked", "data"), { recursive: true });
		chmodSync(join(base, "locked"), 0o000);
	});

	after(() => {
		if (!skipPerms) {
			chmodSync(join(base, "ro"), 0o700);
			chmodSync(join(base, "ro-parent"), 0o700);
			chmodSync(join(base, "locked"), 0o700);
		}
		rmSync(base, { recursive: true, force: true });
	});

	for (const row of ROWS) {
		test(`data directory ${row.label}`, {
			skip: row.perms === true && skipPerms,
		}, async () => {
			const dir = join(base, ...row.sub);
			const seen: Record<"text" | "json", Map<string, Surface[]>> = {
				text: new Map(),
				json: new Map(),
			};
			for (const mode of ["text", "json"] as const) {
				for (const surface of SURFACE_ORDER) {
					const r = await c8WithEnv(
						// No CAMUNDA_BASE_URL / CAMUNDA_REST_ADDRESS: startup must resolve from the data directory.
						{
							C8CTL_DATA_DIR: dir,
							C8CTL_OUTPUT_MODE: mode,
							CAMUNDA_BASE_URL: "",
							CAMUNDA_REST_ADDRESS: "",
						},
						...SURFACES[surface],
					);
					const where = `${surface} (${mode}): ${r.stderr}`;
					if (!row.failing.includes(surface)) {
						assert.doesNotMatch(r.stderr, /C8CTL_DATA_DIR/, where);
						continue;
					}
					assert.strictEqual(r.status, 1, where);
					assert.doesNotMatch(
						r.stderr,
						/Unexpected error|--verbose|Failed to|\n\s+at /,
						where,
					);
					const lines = r.stderr.trim().split("\n");
					assert.strictEqual(lines.length, 1, where);
					const line = lines[0];
					assert.match(line, /C8CTL_DATA_DIR/, where);
					if (mode === "text") {
						assert.ok(line.includes(dir), where);
					} else {
						// JSON escapes Windows backslashes, so check the parsed message.
						const parsed: unknown = JSON.parse(line);
						assert.ok(typeof parsed === "object" && parsed !== null, where);
						const message = Reflect.get(parsed, "message");
						assert.ok(
							typeof message === "string" && message.includes(dir),
							where,
						);
						assert.strictEqual(
							Reflect.get(parsed, "code"),
							"data-dir-unavailable",
							where,
						);
						assert.strictEqual(Reflect.get(parsed, "status"), "error");
					}
					const list = seen[mode].get(line) ?? [];
					list.push(surface);
					seen[mode].set(line, list);
				}
				// Every failing surface prints the identical diagnostic.
				assert.strictEqual(
					seen[mode].size,
					1,
					`${mode}: ${JSON.stringify([...seen[mode]])}`,
				);
				assert.deepStrictEqual([...seen[mode].values()][0], row.failing);
			}
		});
	}
});
