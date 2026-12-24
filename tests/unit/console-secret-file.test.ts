/**
 * `c8ctl console --secret-file`: an operation whose response carries a
 * one-time secret (a new client's secret, a monitoring client's password)
 * requires a new file for it. The file is created (0600, exclusively)
 * before the request, the secret is written to it after the response, and
 * the secret never appears in the output.
 */

import assert from "node:assert";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { specMetadata } from "@camunda8/console-api/spec-metadata";
import {
	consoleSecretCommands,
	consoleSecretFields,
	SECRET_FIELD_NAME,
} from "../../src/utils/command-local/console-secrets.ts";
import {
	createSecretFile,
	discardSecretFile,
	isProtectedDirectory,
	ownsSecretPath,
	writeSecretFile,
} from "../../src/utils/command-local/secret-file.ts";
import { c8Child, c8WithOptions, parseJson } from "../utils/cli.ts";

const dir = mkdtempSync(join(tmpdir(), "c8ctl-console-secret-"));
after(() => rmSync(dir, { recursive: true, force: true }));
/** Whether c8ctl removes a reservation here: every ancestor must be safe. */
const cleansUp = isProtectedDirectory(join(dir, "probe"));

/**
 * A dangling link at `link` (to `target`, which does not exist). Windows
 * creates file symlinks only with elevated privileges: there a directory
 * junction, whose target is removed after it is made, is the dangling link.
 */
function danglingLink(target: string, link: string): void {
	if (process.platform === "win32") {
		mkdirSync(target);
		symlinkSync(target, link, "junction");
		rmSync(target, { recursive: true });
		return;
	}
	symlinkSync(target, link);
}

const PASSWORD = "pw-one-time-7f3a9c";

/** Every property name at any depth of a schema, following `$ref`/`allOf`. */
function propertyNames(
	schema: unknown,
	schemas: Record<string, unknown>,
	seen = new Set<unknown>(),
): string[] {
	let s = schema;
	if (s && typeof s === "object" && "$ref" in s && typeof s.$ref === "string") {
		s = schemas[s.$ref.replace(/^.*\//, "")];
	}
	if (!s || typeof s !== "object" || seen.has(s)) return [];
	seen.add(s);
	const names: string[] = [];
	for (const [key, value] of Object.entries(s)) {
		if (key === "properties" && value && typeof value === "object") {
			for (const [name, prop] of Object.entries(value)) {
				names.push(name, ...propertyNames(prop, schemas, seen));
			}
		} else if (value && typeof value === "object") {
			names.push(...propertyNames(value, schemas, seen));
		}
	}
	return names;
}

/** Whether `text` names `path`, as is or JSON-escaped (Windows backslashes). */
function mentionsPath(text: string, path: string): boolean {
	return (
		text.includes(path) || text.includes(JSON.stringify(path).slice(1, -1))
	);
}

describe("console secret operations", () => {
	test("are derived from the response schemas", () => {
		assert.deepStrictEqual(consoleSecretCommands(), [
			"console client create",
			"console monitoring-client create",
			"console monitoring-client-password rotate",
		]);
		assert.deepStrictEqual(consoleSecretFields("createClient"), [
			"clientSecret",
		]);
		assert.deepStrictEqual(
			consoleSecretFields("rotateMonitoringClientPassword"),
			["password"],
		);
		assert.deepStrictEqual(consoleSecretFields("getClusters"), []);
	});

	test("every operation returning a secret-named field is covered", () => {
		const schemas: Record<string, unknown> = { ...specMetadata.schemas };
		for (const op of Object.values(specMetadata.operations)) {
			if (!op.successResponseSchemaRef || !op.methodName) continue;
			const named = propertyNames(
				{ $ref: op.successResponseSchemaRef },
				schemas,
			).filter((n) => SECRET_FIELD_NAME.test(n));
			for (const name of named) {
				assert.ok(
					consoleSecretFields(op.methodName).includes(name),
					`${op.methodName} returns ${name}, which --secret-file does not cover`,
				);
			}
		}
	});
});

describe("secret file", () => {
	test("is created 0600 and refuses an existing file or a symlink", () => {
		const path = join(dir, "unit-new");
		const file = createSecretFile(path);
		writeSecretFile(file, "s3");
		assert.strictEqual(readFileSync(path, "utf8"), "s3");
		if (process.platform !== "win32") {
			assert.strictEqual(statSync(path).mode & 0o777, 0o600);
		}
		assert.throws(() => createSecretFile(path), /EEXIST/);
		const link = join(dir, "unit-link");
		danglingLink(join(dir, "unit-target"), link);
		assert.throws(() => createSecretFile(link));
		assert.ok(!existsSync(join(dir, "unit-target")));
	});

	test("is 0600 even when the umask masks owner read", () => {
		const posix = process.platform !== "win32";
		const previous = posix ? process.umask(0o477) : 0;
		try {
			const path = join(dir, "unit-umask");
			const file = createSecretFile(path);
			writeSecretFile(file, "s");
			if (posix) assert.strictEqual(statSync(path).mode & 0o777, 0o600);
			assert.strictEqual(readFileSync(path, "utf8"), "s");
		} finally {
			if (posix) process.umask(previous);
		}
	});

	test("a failed flush or close is thrown, and the file is closed once", () => {
		for (const failing of ["fsync", "close"] as const) {
			const file = createSecretFile(join(dir, `unit-${failing}`));
			let closes = 0;
			assert.throws(
				() =>
					writeSecretFile(file, "s", {
						[failing]: () => {
							throw new Error("EIO: i/o error");
						},
						...(failing === "fsync" && {
							close: () => {
								closes++;
							},
						}),
					}),
				/EIO/,
			);
			assert.ok(file.closed);
			if (failing === "fsync") assert.strictEqual(closes, 1);
			discardSecretFile(file);
		}
	});

	test("is removed only from a directory other users cannot change", () => {
		const removed = createSecretFile(join(dir, "unit-protected"));
		if (isProtectedDirectory(removed.path)) {
			assert.strictEqual(discardSecretFile(removed), "removed");
			assert.ok(!existsSync(removed.path));
		} else {
			discardSecretFile(removed);
		}
		if (process.platform === "win32") return;
		const shared = mkdtempSync(join(dir, "shared-"));
		chmodSync(shared, 0o777);
		try {
			const file = createSecretFile(join(shared, "secret"));
			assert.ok(!isProtectedDirectory(file.path));
			assert.strictEqual(discardSecretFile(file), "kept");
			assert.ok(existsSync(file.path));
			chmodSync(shared, 0o1777);
			assert.strictEqual(isProtectedDirectory(file.path), cleansUp);
			assert.strictEqual(
				discardSecretFile(file),
				cleansUp ? "removed" : "kept",
			);
			assert.strictEqual(existsSync(file.path), !cleansUp);
		} finally {
			chmodSync(shared, 0o700);
		}
		// An ancestor another user can change makes the path unsafe too.
		const outer = mkdtempSync(join(dir, "outer-"));
		const inner = join(outer, "private");
		mkdirSync(inner, { mode: 0o700 });
		chmodSync(outer, 0o777);
		try {
			const nested = createSecretFile(join(inner, "secret"));
			assert.ok(!isProtectedDirectory(nested.path));
			assert.strictEqual(discardSecretFile(nested), "kept");
			assert.ok(existsSync(nested.path));
		} finally {
			chmodSync(outer, 0o700);
		}
	});

	test("a path replaced while the request was pending is never removed", () => {
		const path = join(dir, "unit-replaced");
		const file = createSecretFile(path);
		unlinkSync(path);
		writeFileSync(path, "someone else's");
		assert.ok(!ownsSecretPath(file));
		assert.throws(() => writeSecretFile(file, "s"), /replaced or removed/);
		discardSecretFile(file);
		assert.strictEqual(readFileSync(path, "utf8"), "someone else's");
	});

	test("a failed write throws and closes the file", () => {
		const file = createSecretFile(join(dir, "unit-fail"));
		assert.throws(
			() =>
				writeSecretFile(file, "s", {
					write: () => {
						throw new Error("ENOSPC: no space left on device");
					},
				}),
			/ENOSPC/,
		);
	});
});

/** A local Console that answers the token endpoint and the rotation. */
async function withConsole(
	respond: (res: import("node:http").ServerResponse) => void,
	run: (env: Record<string, string>, requests: string[]) => Promise<void>,
) {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			res.setHeader("content-type", "application/json");
			if (req.url === "/oauth/token") {
				res.end(
					JSON.stringify({
						access_token: "the-token",
						token_type: "Bearer",
						expires_in: 3600,
					}),
				);
				return;
			}
			requests.push(`${req.method} ${req.url}`);
			respond(res);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	try {
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const base = `http://127.0.0.1:${address.port}`;
		await run(
			{
				HOME: dir,
				C8CTL_DATA_DIR: dir,
				CAMUNDA_CONSOLE_CLIENT_ID: "console-id",
				CAMUNDA_CONSOLE_CLIENT_SECRET: "console-client-credential",
				CAMUNDA_CONSOLE_BASE_URL: base,
				CAMUNDA_CONSOLE_OAUTH_URL: `${base}/oauth/token`,
				CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
			},
			requests,
		);
	} finally {
		server.close();
	}
}

const ROTATE = ["monitoring-client-password", "rotate", "c1", "m1"];

function rotate(env: Record<string, string>, ...extra: string[]) {
	return c8WithOptions(
		{ isolatedEnv: true, env },
		"console",
		...ROTATE,
		...extra,
	);
}

const ok = (res: import("node:http").ServerResponse) =>
	res.end(JSON.stringify({ uuid: "m1", name: "m", password: PASSWORD }));

describe("c8ctl console --secret-file", () => {
	test("without it, nothing is sent and the error names the flag", async () => {
		await withConsole(ok, async (env, requests) => {
			const r = await rotate(env);
			assert.notStrictEqual(r.status, 0);
			assert.match(r.stderr, /--secret-file <path>/);
			assert.match(r.stderr, /nothing was sent/);
			assert.deepStrictEqual(requests, []);
		});
	});

	test("an existing file or a symlink: nothing is sent, nothing overwritten", async () => {
		await withConsole(ok, async (env, requests) => {
			const existing = join(dir, "existing");
			writeFileSync(existing, "keep");
			const r = await rotate(env, "--secret-file", existing);
			assert.notStrictEqual(r.status, 0);
			assert.match(r.stderr, /already exists/);
			assert.strictEqual(readFileSync(existing, "utf8"), "keep");
			const link = join(dir, "link");
			danglingLink(join(dir, "link-target"), link);
			const l = await rotate(env, "--secret-file", link);
			assert.notStrictEqual(l.status, 0);
			assert.ok(!existsSync(join(dir, "link-target")));
			assert.deepStrictEqual(requests, []);
		});
	});

	test("success writes the exact secret 0600 and never prints it", async () => {
		await withConsole(ok, async (env, requests) => {
			const path = join(dir, "rotated");
			const r = await rotate(env, "--secret-file", path, "--json");
			assert.strictEqual(r.status, 0, r.stderr);
			assert.strictEqual(requests.length, 1);
			assert.strictEqual(readFileSync(path, "utf8"), PASSWORD);
			if (process.platform !== "win32") {
				assert.strictEqual(statSync(path).mode & 0o777, 0o600);
			}
			assert.ok(!r.stdout.includes(PASSWORD));
			assert.ok(!r.stderr.includes(PASSWORD));
			const out = parseJson(r);
			assert.strictEqual(out.password, "[REDACTED]");
			assert.strictEqual(out.secretFile, path);

			const textPath = join(dir, "rotated-text");
			const t = await rotate(env, "--secret-file", textPath);
			assert.strictEqual(t.status, 0, t.stderr);
			assert.ok(!t.stdout.includes(PASSWORD));
			assert.ok(mentionsPath(t.stdout, textPath), t.stdout);
		});
	});

	/**
	 * Interrupt the CLI while the rotation is in flight and answer only once
	 * it has reported the interrupt, so the signal is handled before the answer.
	 */
	async function interruptedRotation(
		answer: (res: import("node:http").ServerResponse) => void,
		path: string,
		signal: NodeJS.Signals,
	) {
		let child: import("node:child_process").ChildProcess | undefined;
		let pending: import("node:http").ServerResponse | undefined;
		let stderr = "";
		let interrupted = false;
		const release = () => {
			if (interrupted && pending) {
				const res = pending;
				pending = undefined;
				answer(res);
			}
		};
		let result: { code: number | null; stderr: string; requests: number } = {
			code: null,
			stderr: "",
			requests: 0,
		};
		await withConsole(
			(res) => {
				pending = res;
				child?.kill(signal);
				release();
			},
			async (env, requests) => {
				child = c8Child(env, "console", ...ROTATE, "--secret-file", path);
				child.stderr?.on("data", (d) => {
					stderr += d;
					if (!interrupted && /Interrupt received/.test(stderr)) {
						interrupted = true;
						release();
					}
				});
				child.stdout?.resume();
				const timer = setTimeout(() => {
					pending?.destroy();
					child?.kill("SIGKILL");
				}, 30_000);
				const code = await new Promise<number | null>((r) =>
					child?.on("close", (c) => r(c)),
				);
				clearTimeout(timer);
				result = { code, stderr, requests: requests.length };
			},
		);
		return result;
	}

	const noChildSignals =
		process.platform === "win32" && "no signal delivery to a child on Windows";

	for (const [signal, exitCode] of [
		["SIGINT", 130],
		["SIGTERM", 143],
		["SIGHUP", 129],
	] satisfies [NodeJS.Signals, number][]) {
		test(`${signal} while the rotation is in flight still saves the secret, exit ${exitCode}`, {
			skip: noChildSignals,
		}, async () => {
			const path = join(dir, `interrupted-${signal}`);
			const r = await interruptedRotation(ok, path, signal);
			assert.strictEqual(r.requests, 1);
			assert.strictEqual(readFileSync(path, "utf8"), PASSWORD);
			assert.match(r.stderr, /Interrupt received/);
			assert.ok(!r.stderr.includes(PASSWORD));
			assert.strictEqual(r.code, exitCode);
		});

		test(`${signal} then a lost answer: the failure is reported, exit stays ${exitCode}`, {
			skip: noChildSignals,
		}, async () => {
			const path = join(dir, `interrupted-lost-${signal}`);
			const r = await interruptedRotation(
				(res) => {
					res.statusCode = 504;
					res.end(JSON.stringify({ title: "gateway timeout" }));
				},
				path,
				signal,
			);
			assert.ok(r.requests >= 1);
			assert.strictEqual(existsSync(path), !cleansUp);
			assert.match(r.stderr, /may have succeeded/);
			assert.strictEqual(r.code, exitCode);
		});
	}

	test("a failed request (HTTP 500) leaves no file and says it may have succeeded", async () => {
		await withConsole(
			(res) => {
				res.statusCode = 500;
				res.end(JSON.stringify({ title: "boom" }));
			},
			async (env, requests) => {
				const path = join(dir, "failed");
				const r = await rotate(env, "--secret-file", path);
				assert.notStrictEqual(r.status, 0);
				assert.strictEqual(requests.length, 1);
				assert.strictEqual(existsSync(path), !cleansUp);
				// Console can answer 500 after applying a rotation.
				assert.match(r.stderr, /may have succeeded/);
				assert.match(r.stderr, /rotate it again/);
			},
		);
	});

	test("a lost answer says the secret may have been issued", async () => {
		await withConsole(
			(res) => {
				res.statusCode = 504;
				res.end(JSON.stringify({ title: "gateway timeout" }));
			},
			async (env, requests) => {
				const path = join(dir, "lost");
				const r = await rotate(env, "--secret-file", path);
				assert.notStrictEqual(r.status, 0);
				assert.ok(requests.length >= 1);
				assert.strictEqual(existsSync(path), !cleansUp);
				assert.match(r.stderr, /may have succeeded/);
				assert.match(r.stderr, /rotate it again/);
			},
		);
	});

	test("a lost create answer says to check for the client, not to rotate", async () => {
		await withConsole(
			(res) => {
				res.statusCode = 504;
				res.end(JSON.stringify({ title: "gateway timeout" }));
			},
			async (env) => {
				const path = join(dir, "lost-create");
				const r = await c8WithOptions(
					{ isolatedEnv: true, env },
					"console",
					"client",
					"create",
					"c1",
					"--clientName",
					"n",
					"--secret-file",
					path,
				);
				assert.notStrictEqual(r.status, 0);
				assert.strictEqual(existsSync(path), !cleansUp);
				assert.match(r.stderr, /may have succeeded/);
				assert.match(r.stderr, /delete it before creating a replacement/);
				assert.doesNotMatch(r.stderr, /rotate/);
			},
		);
	});

	test("a secret that cannot be saved is reported without printing it", async () => {
		// A response without the secret field: nothing can be written.
		await withConsole(
			(res) => res.end(JSON.stringify({ uuid: "m1", name: "m" })),
			async (env) => {
				const path = join(dir, "unsaved");
				const r = await rotate(env, "--secret-file", path);
				assert.notStrictEqual(r.status, 0);
				assert.match(r.stderr, /NOT saved/);
				assert.match(r.stderr, /rotate it again/);
				assert.strictEqual(existsSync(path), !cleansUp);
			},
		);
	});

	test("--dry-run needs no --secret-file; other operations refuse it", async () => {
		await withConsole(ok, async (env, requests) => {
			const dry = await rotate(env, "--dry-run");
			assert.strictEqual(dry.status, 0, dry.stderr);
			const other = await c8WithOptions(
				{ isolatedEnv: true, env },
				"console",
				"clusters",
				"get",
				"--secret-file",
				join(dir, "other"),
			);
			assert.notStrictEqual(other.status, 0);
			assert.match(other.stderr, /does not take --secret-file/);
			assert.ok(!existsSync(join(dir, "other")));
			assert.deepStrictEqual(requests, []);
		});
	});

	test("help documents the flag", async () => {
		const r = await c8WithOptions(
			{ isolatedEnv: true, env: { HOME: dir, C8CTL_DATA_DIR: dir } },
			"console",
			...ROTATE.slice(0, 2),
			"--help",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		assert.match(r.stdout, /--secret-file <path> \(required\)/);
	});

	test("help --json and the catalog list the required flag", async () => {
		const env = { HOME: dir, C8CTL_DATA_DIR: dir };
		for (const args of [
			["console", ...ROTATE.slice(0, 2), "--help", "--json"],
			["catalog", "--namespace", "console", "--json"],
		]) {
			const r = await c8WithOptions({ isolatedEnv: true, env }, ...args);
			assert.strictEqual(r.status, 0, r.stderr);
			assert.match(r.stdout, /"name":\s*"secret-file"/, args.join(" "));
			assert.match(r.stdout, /"required":\s*true/);
		}
	});

	test("a malformed --body is reported without quoting it", async () => {
		const leak = "zz-connector-secret-91";
		const r = await c8WithOptions(
			{ isolatedEnv: true, env: { HOME: dir, C8CTL_DATA_DIR: dir } },
			"console",
			"client",
			"create",
			"c1",
			"--body",
			`{"name": "${leak}"`,
			"--dry-run",
		);
		assert.notStrictEqual(r.status, 0);
		assert.match(r.stderr, /not valid JSON/);
		assert.ok(!r.stderr.includes(leak), r.stderr);
		assert.ok(!r.stdout.includes(leak), r.stdout);
	});
});
