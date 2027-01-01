/**
 * User login: the auth services against a local identity provider, and the
 * `auth login` / `auth logout` commands as subprocesses.
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { C8ctlContext, C8ctlEvent } from "../../src/core/index.ts";
import {
	addProfile,
	allowedAuthHosts,
	authLogin,
	authLogout,
	authLogoutAll,
	getAuthAccessToken,
	getProfile,
	listAuthLogins,
	listProfiles,
	resolveAuthTarget,
	trustAuthHost,
	updateProfile,
} from "../../src/services/index.ts";
import { BROWSER_STUB } from "../utils/browser-stub.ts";
import { c8WithOptions, cliEntry } from "../utils/cli.ts";
import { type FakeIdp, startFakeIdp } from "../utils/fake-idp.ts";

const FAKE_TTY = pathToFileURL(
	join(import.meta.dirname, "..", "utils", "fake-tty.ts"),
).href;

// The login client refuses a directory that the group can write to, which a
// umask of 0002 creates. Subprocesses inherit this.
process.umask(0o022);

let dir: string;
let dataDir: string;
let idp: FakeIdp;
let ctx: C8ctlContext;
let events: C8ctlEvent[];

beforeEach(async () => {
	// The real path, because the login client reports resolved paths and the
	// temporary directory of macOS is behind a symbolic link.
	dir = realpathSync(mkdtempSync(join(tmpdir(), "c8ctl-auth-")));
	// Not created yet: the first login of a new installation.
	dataDir = join(dir, "data");
	idp = await startFakeIdp();
	events = [];
	ctx = {
		dataDir,
		modelerDir: join(dir, "modeler"),
		onProgress: (event) => events.push(event),
		openUrl: (url) => {
			void idp.browse(url);
		},
	};
});

afterEach(async () => {
	await idp.close();
	rmSync(dir, { recursive: true, force: true });
});

const trust = () => trustAuthHost({ issuer: idp.url, host: idp.host }, ctx);

function saveProfile(name: string, baseUrl: string) {
	return addProfile({ profile: { name, baseUrl } }, ctx);
}

/** Save profiles as a c8ctl from before profile ids did. */
function writeProfiles(
	profiles: { name: string; baseUrl: string; id?: string }[],
) {
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(join(dataDir, "profiles.json"), JSON.stringify({ profiles }));
}

describe("allowed hosts", () => {
	/** Whether the login client accepts `url` for `issuer` with our list. */
	async function accepts(issuer: string, url: string): Promise<boolean> {
		// A login whose component advertises `issuer`: the client checks the
		// host right after it read the discovery document.
		const { login, isAuthError } = await import("@camunda8/security-client");
		try {
			await login(
				{ url, key: "k" },
				{
					tokenDir: join(dir, "tokens"),
					allowedHosts: allowedAuthHosts(ctx),
					fetch: async (input) =>
						String(input).endsWith("/.well-known/camunda-auth")
							? Response.json({
									version: 1,
									clients: [{ id: "c", issuer, client_id: "c" }],
								})
							: new Response(null, { status: 500 }),
				},
			);
			return true;
		} catch (error) {
			assert.ok(isAuthError(error));
			return error.code !== "host-not-allowed";
		}
	}

	for (const domain of [
		"camunda.io",
		"ultrawombat.com",
		"dev.ultrawombat.com",
	]) {
		const stage = domain.startsWith("dev.") ? "dev.ultrawombat.com" : domain;
		const issuer = `https://weblogin.cloud.${stage}/`;

		test(`${domain}: Hub, clusters, physical tenants and MCP are accepted`, async () => {
			for (const url of [
				`https://hub.${domain}`,
				`https://hub.${domain}/api/v2`,
				`https://bru-2.api.${domain}/cluster-id`,
				`https://bru-2.api.${domain}/cluster-id/physical-tenants/tenant-a`,
				`https://bru-2.api.${domain}/cluster-id/mcp/cluster`,
			]) {
				assert.ok(await accepts(issuer, url), url);
			}
		});

		test(`${domain}: every other host is refused`, async () => {
			for (const url of [
				`https://bru-2.connectors.${domain}/cluster-id`,
				`https://console.cloud.${domain}`,
				`https://id.bru-2.privateconnectivity.${domain}`,
				`https://api.${domain}`,
				`https://hub.${domain}.example.com`,
				`https://hub.${domain}:8443`,
				"https://example.com",
			]) {
				assert.ok(!(await accepts(issuer, url)), url);
			}
		});
	}

	test("a setting adds hosts for a SaaS issuer and keeps the built-in ones", async () => {
		const issuer = "https://weblogin.cloud.camunda.io/";
		await trustAuthHost({ issuer, host: "proxy.example.com:443" }, ctx);
		assert.ok(await accepts(issuer, "https://proxy.example.com"));
		assert.ok(await accepts(issuer, "https://hub.camunda.io"));
	});

	test("a malformed file is an error and is not overwritten", async () => {
		mkdirSync(dataDir, { recursive: true });
		const file = join(dataDir, "auth-hosts.json");
		writeFileSync(file, '{"allowedHosts": {"https://idp": "oc"}}');
		await assert.rejects(trust(), { code: "invalid-config" });
		assert.match(readFileSync(file, "utf-8"), /"https:\/\/idp": "oc"/);
	});

	test("an approval waits for another writer and keeps its pair", async () => {
		mkdirSync(dataDir, { recursive: true });
		const file = join(dataDir, "auth-hosts.json");
		writeFileSync(`${file}.lock`, "");
		const approval = trust();
		// The other writer finishes while this approval is under way.
		const other = { "https://other.example.com": ["oc.example.com:443"] };
		writeFileSync(file, JSON.stringify({ allowedHosts: other }));
		rmSync(`${file}.lock`);
		await approval;
		assert.deepStrictEqual(JSON.parse(readFileSync(file, "utf-8")), {
			allowedHosts: { ...other, [idp.url]: [idp.host] },
		});
		assert.deepStrictEqual(readdirSync(dataDir), ["auth-hosts.json"]);
	});

	test("waiting for another writer can be cancelled", async () => {
		mkdirSync(dataDir, { recursive: true });
		const lock = join(dataDir, "auth-hosts.json.lock");
		writeFileSync(lock, "");
		const controller = new AbortController();
		const approval = trustAuthHost(
			{ issuer: idp.url, host: idp.host },
			{ ...ctx, signal: controller.signal },
		);
		controller.abort();
		await assert.rejects(approval, { code: "cancelled" });
		assert.deepStrictEqual(readdirSync(dataDir), ["auth-hosts.json.lock"]);
	});

	test("only one exact host with its port can be approved", async () => {
		for (const host of ["*.example.com:443", "oc.example.com", "a/b:1", ""]) {
			await assert.rejects(trustAuthHost({ issuer: idp.url, host }, ctx), {
				code: "invalid-input",
				field: "host",
			});
		}
	});
});

describe("target of a login", () => {
	test("no URL is the SaaS Hub; a Hub URL never becomes a profile", async () => {
		assert.deepStrictEqual(await resolveAuthTarget({}, ctx), {
			kind: "hub",
			url: "https://hub.camunda.io",
		});
		assert.deepStrictEqual(
			await resolveAuthTarget(
				{ url: "https://hub.dev.ultrawombat.com/api/v2" },
				ctx,
			),
			{ kind: "hub", url: "https://hub.dev.ultrawombat.com" },
		);
	});

	test("a URL matches a profile with or without /v2, slash or host case", async () => {
		await saveProfile("prod", "https://oc.example.com/v2");
		for (const url of [
			"https://oc.example.com",
			"https://OC.example.com/",
			"https://oc.example.com:443/v2/",
		]) {
			const target = await resolveAuthTarget({ url }, ctx);
			assert.strictEqual(target.profile, "prod", url);
			assert.strictEqual(target.url, "https://oc.example.com");
		}
	});

	test("the path counts: another physical tenant is another target", async () => {
		await saveProfile("a", "https://oc.example.com/physical-tenants/a/v2");
		const target = await resolveAuthTarget(
			{ url: "https://oc.example.com/physical-tenants/b" },
			ctx,
		);
		assert.deepStrictEqual(target, {
			kind: "profile",
			url: "https://oc.example.com/physical-tenants/b",
			profile: "oc.example.com-physical-tenants-b",
			create: true,
		});
	});

	test("only /v2 is removed: another version-like segment names a tenant", async () => {
		await saveProfile("root", "https://oc.example.com/physical-tenants");
		for (const segment of ["v1", "v3", "V10"]) {
			const url = `https://oc.example.com/physical-tenants/${segment}`;
			for (const suffix of ["", "/", "/v2"]) {
				const target = await resolveAuthTarget({ url: url + suffix }, ctx);
				assert.strictEqual(target.url, url);
				assert.strictEqual(target.create, true, url + suffix);
			}
		}
	});

	test("a SaaS profile with a zeebe host uses the api host", async () => {
		await saveProfile("saas", "https://bru-2.zeebe.camunda.io/cluster-id");
		const target = await resolveAuthTarget(
			{ url: "https://bru-2.api.camunda.io/cluster-id" },
			ctx,
		);
		assert.strictEqual(target.profile, "saas");
		assert.strictEqual(target.url, "https://bru-2.api.camunda.io/cluster-id");
	});

	test("several matching profiles fail and are listed; a name selects one", async () => {
		await saveProfile("one", "https://oc.example.com");
		await saveProfile("two", "https://oc.example.com/v2");
		const url = "https://oc.example.com";
		await assert.rejects(resolveAuthTarget({ url }, ctx), {
			code: "multiple-profiles",
			message: /one, two/,
		});
		const target = await resolveAuthTarget({ url, profile: "two" }, ctx);
		assert.strictEqual(target.profile, "two");
	});

	test("a profile with another URL than the given one is refused", async () => {
		await saveProfile("one", "https://oc.example.com");
		await assert.rejects(
			resolveAuthTarget({ url: "https://b.example.com", profile: "one" }, ctx),
			{ code: "invalid-input", field: "url" },
		);
	});

	test("a URL with credentials, a query or no scheme is refused", async () => {
		for (const url of [
			"https://user:pass@oc.example.com",
			"https://oc.example.com?a=b",
			"localhost:8080",
			"oc.example.com",
		]) {
			await assert.rejects(
				resolveAuthTarget({ url }, ctx),
				(error: Error & { code?: string }) =>
					error.code === "invalid-input" && !error.message.includes("pass@"),
				url,
			);
		}
	});
});

describe("login and logout services", () => {
	test("an unknown issuer fails with the exact pair and changes nothing", async () => {
		await assert.rejects(authLogin({ url: idp.url }, ctx), {
			code: "host-not-allowed",
			details: {
				authCode: "host-not-allowed",
				issuer: idp.url,
				host: idp.host,
				canTrust: true,
			},
		});
		assert.deepStrictEqual((await listProfiles({}, ctx)).items, []);
	});

	test("allowHttp does not make an issuer trusted", async () => {
		await assert.rejects(authLogin({ url: idp.url, allowHttp: true }, ctx), {
			code: "host-not-allowed",
		});
	});

	test("an unlisted host cannot be approved for a SaaS issuer", async () => {
		idp.advertisedIssuer = "https://weblogin.cloud.camunda.io/";
		await assert.rejects(
			authLogin({ url: idp.url }, ctx),
			(error: Error & { details?: Record<string, unknown> }) =>
				error.details?.canTrust === false,
		);
	});

	test("a login creates a profile; the token goes only to an allowed host", async () => {
		await trust();
		const result = await authLogin({ url: `${idp.url}/v2` }, ctx);
		assert.strictEqual(result.create, true);
		assert.strictEqual(result.identity.username, "demo");

		const name = result.profile ?? "";
		const profile = await getProfile({ name }, ctx);
		// With the /v2 that `c8ctl open` needs.
		assert.strictEqual(profile.baseUrl, `${idp.url}/v2`);
		const { logins } = await listAuthLogins({}, ctx);
		assert.deepStrictEqual(
			logins.map((l) => l.key),
			[profile.id],
		);

		const token = await getAuthAccessToken(
			{ profile: name, targetUrl: idp.url },
			ctx,
		);
		assert.ok(token.accessToken.length > 0);
		await assert.rejects(
			getAuthAccessToken(
				{ profile: name, targetUrl: "https://evil.example.com" },
				ctx,
			),
			{ code: "host-not-allowed" },
		);
	});

	test("a profile without an id gets one, and a rename keeps the login", async () => {
		await trust();
		writeProfiles([{ name: "old", baseUrl: `${idp.url}/v2` }]);
		const result = await authLogin({ url: idp.url }, ctx);
		assert.strictEqual(result.create, undefined);
		assert.ok((await getProfile({ name: "old" }, ctx)).id);

		await updateProfile({ name: "old", profile: { name: "new" } }, ctx);
		const token = await getAuthAccessToken(
			{ profile: "new", targetUrl: idp.url },
			ctx,
		);
		assert.ok(token.accessToken);
	});

	test("concurrent first logins of a profile without an id share one key", async () => {
		await trust();
		writeProfiles([{ name: "old", baseUrl: `${idp.url}/v2` }]);
		const lock = join(dataDir, "profiles.json.lock");
		const lockedInBrowser: boolean[] = [];
		const browserCtx: C8ctlContext = {
			...ctx,
			openUrl: (url) => {
				lockedInBrowser.push(existsSync(lock));
				void idp.browse(url);
			},
		};
		await Promise.all([
			authLogin({ url: idp.url }, browserCtx),
			authLogin({ url: idp.url }, browserCtx),
		]);
		const { id } = await getProfile({ name: "old" }, ctx);
		assert.ok(id);
		assert.deepStrictEqual(
			(await listAuthLogins({}, ctx)).logins.map((l) => l.key),
			[id],
		);
		assert.ok(lockedInBrowser.length > 0);
		assert.ok(!lockedInBrowser.includes(true), "released before the browser");
		assert.ok(!existsSync(lock));
	});

	test("a first login that waited for another one uses the id it saved", async () => {
		await trust();
		const profile = { name: "old", baseUrl: `${idp.url}/v2` };
		writeProfiles([profile]);
		const lock = join(dataDir, "profiles.json.lock");
		writeFileSync(lock, "");
		// The call has read the profile, without an id, when it returns.
		const login = authLogin({ url: idp.url }, ctx);
		writeProfiles([{ ...profile, id: "saved-meanwhile" }]);
		rmSync(lock);
		await login;
		const keys = async () =>
			(await listAuthLogins({}, ctx)).logins.map((l) => l.key);
		assert.deepStrictEqual(await keys(), ["saved-meanwhile"]);
		assert.strictEqual(
			(await getProfile({ name: "old" }, ctx)).id,
			"saved-meanwhile",
		);

		// A profile with an id needs no lock, so a held one does not matter.
		writeFileSync(lock, "");
		await authLogin({ url: idp.url }, ctx);
		assert.deepStrictEqual(await keys(), ["saved-meanwhile"]);
	});

	test("two physical tenants on one host have separate logins", async () => {
		await trust();
		const a = `${idp.url}/physical-tenants/a`;
		const b = `${idp.url}/physical-tenants/b`;
		await authLogin({ url: a }, ctx);
		await authLogin({ url: b }, ctx);
		assert.strictEqual((await listAuthLogins({}, ctx)).logins.length, 2);

		assert.strictEqual(
			(await authLogout({ url: a }, ctx)).status,
			"logged-out",
		);
		assert.deepStrictEqual(idp.revoked, ["refresh-1"]);
		await assert.rejects(getAuthAccessToken({ url: a, targetUrl: a }, ctx), {
			code: "login-required",
		});
		assert.ok(
			(await getAuthAccessToken({ url: b, targetUrl: b }, ctx)).accessToken,
		);
	});

	test("a Modeler connection keeps its own id as the key", async () => {
		await trust();
		mkdirSync(join(dir, "modeler"), { recursive: true });
		writeFileSync(
			join(dir, "modeler", "settings.json"),
			JSON.stringify({
				"connectionManagerPlugin.c8connections": [
					{
						id: "conn-1",
						name: "Local",
						targetType: "selfHosted",
						contactPoint: idp.url,
					},
				],
			}),
		);
		await authLogin({ url: idp.url }, ctx);
		const { logins } = await listAuthLogins({}, ctx);
		assert.deepStrictEqual(
			logins.map((l) => l.key),
			["conn-1"],
		);
		assert.ok(!existsSync(join(dataDir, "profiles.json")));
	});

	test("logout never creates a profile", async () => {
		await assert.rejects(authLogout({ url: idp.url }, ctx), {
			code: "profile-not-found",
		});
		assert.deepStrictEqual((await listProfiles({}, ctx)).items, []);
	});

	test("logout of everything revokes each login", async () => {
		await trust();
		await authLogin({ url: `${idp.url}/a` }, ctx);
		await authLogin({ url: `${idp.url}/b` }, ctx);
		const { entries } = await authLogoutAll({}, ctx);
		assert.deepStrictEqual(
			entries.map((e) => e.status),
			["logged-out", "logged-out"],
		);
		assert.deepStrictEqual(idp.revoked.sort(), ["refresh-1", "refresh-2"]);
	});

	test("an invalid hosts file stops logins and tokens, but no logout", async () => {
		await trust();
		const a = `${idp.url}/a`;
		await authLogin({ url: a }, ctx);
		await authLogin({ url: `${idp.url}/b` }, ctx);
		writeFileSync(join(dataDir, "auth-hosts.json"), "not json");

		const invalid = { code: "invalid-config" };
		await assert.rejects(authLogin({ url: a }, ctx), invalid);
		await assert.rejects(
			getAuthAccessToken({ url: a, targetUrl: a }, ctx),
			invalid,
		);

		assert.strictEqual((await listAuthLogins({}, ctx)).logins.length, 2);
		assert.strictEqual(
			(await authLogout({ url: a }, ctx)).status,
			"logged-out",
		);
		const { entries } = await authLogoutAll({}, ctx);
		assert.deepStrictEqual(
			entries.map((e) => e.status),
			["logged-out"],
		);
		assert.deepStrictEqual(idp.revoked.sort(), ["refresh-1", "refresh-2"]);
	});

	test("several clients fail with their ids; an id selects one", async () => {
		await trust();
		idp.clientIds = ["first", "second"];
		await assert.rejects(authLogin({ url: idp.url }, ctx), {
			code: "multiple-clients",
		});
		await assert.rejects(
			authLogin({ url: idp.url, discoveryClientId: "third" }, ctx),
			{ code: "invalid-input", field: "discoveryClientId" },
		);
		await authLogin({ url: idp.url, discoveryClientId: "second" }, ctx);
		const { logins } = await listAuthLogins({}, ctx);
		assert.strictEqual(logins[0]?.clientId, "oauth-second");
	});

	test("without openUrl the login URL arrives as an event", async () => {
		await trust();
		await authLogin(
			{ url: idp.url },
			{
				...ctx,
				openUrl: undefined,
				onProgress: (event) => {
					if (event.type === "progress" && event.phase === "login-url") {
						void idp.browse(String(event.data?.url));
					}
				},
			},
		);
		assert.strictEqual((await listAuthLogins({}, ctx)).logins.length, 1);
	});

	test("an abort cancels the login and leaves no profile", async () => {
		await trust();
		const controller = new AbortController();
		await assert.rejects(
			authLogin(
				{ url: idp.url },
				{
					...ctx,
					signal: controller.signal,
					openUrl: () => controller.abort(),
				},
			),
			{ code: "cancelled" },
		);
		assert.deepStrictEqual((await listProfiles({}, ctx)).items, []);
	});

	describe("a cancellation after the login was stored", () => {
		const stored = () =>
			existsSync(join(dataDir, "auth")) &&
			readdirSync(join(dataDir, "auth")).some((f) => f.endsWith(".json"));

		async function leavesNothing(cancelled: C8ctlContext) {
			await trust();
			await assert.rejects(authLogin({ url: idp.url }, cancelled), {
				code: "cancelled",
			});
			assert.deepStrictEqual((await listAuthLogins({}, ctx)).logins, []);
			assert.deepStrictEqual(idp.revoked, ["refresh-1"]);
			assert.deepStrictEqual((await listProfiles({}, ctx)).items, []);
		}

		test("seen by the login client removes the login", async () => {
			const { signal } = new AbortController();
			Object.defineProperty(signal, "aborted", { get: stored });
			await leavesNothing({ ...ctx, signal });
		});

		test("seen while saving the profile removes the login", async () => {
			const controller = new AbortController();
			await leavesNothing({
				...ctx,
				// Read again for each step: the first one after the login aborts.
				get signal() {
					if (stored()) controller.abort();
					return controller.signal;
				},
			});
		});
	});

	test("each Hub has its own login", async () => {
		await trust();
		const hubs = ["https://hub.camunda.io", "https://hub.dev.ultrawombat.com"];
		// Hub is not reachable here: its requests go to the local provider.
		const fetchHub: typeof fetch = (input, init) => {
			const url = new URL(String(input));
			return fetch(
				hubs.includes(url.origin) ? `${idp.url}${url.pathname}` : input,
				init,
			);
		};
		for (const url of hubs) {
			await trustAuthHost(
				{ issuer: idp.url, host: `${new URL(url).host}:443` },
				ctx,
			);
			await authLogin({ url }, { ...ctx, fetch: fetchHub });
		}
		assert.deepStrictEqual(
			(await listAuthLogins({}, ctx)).logins.map((l) => l.url).sort(),
			hubs,
		);

		await authLogout({ url: hubs[1] }, ctx);
		assert.deepStrictEqual(idp.revoked, ["refresh-2"]);
		assert.deepStrictEqual(
			(await listAuthLogins({}, ctx)).logins.map((l) => l.url),
			[hubs[0]],
		);
		// Without a URL, the target is the production Hub.
		const { accessToken } = await getAuthAccessToken(
			{ targetUrl: hubs[0] },
			ctx,
		);
		assert.ok(accessToken);
	});

	test("a port out of range is refused", async () => {
		await assert.rejects(authLogin({ url: idp.url, port: 70000 }, ctx), {
			code: "invalid-input",
			field: "port",
		});
	});

	test("a URL without a discovery document offers no login", async () => {
		await assert.rejects(
			authLogin(
				{ url: idp.url },
				{ ...ctx, fetch: async () => new Response(null, { status: 404 }) },
			),
			{ code: "login-unavailable" },
		);
	});
});

describe("auth commands", () => {
	const c8 = (...args: string[]) =>
		c8WithOptions(
			{
				nodeArgs: ["--import", BROWSER_STUB],
				env: { C8CTL_DATA_DIR: dataDir },
			},
			...args,
		);

	/**
	 * Run `auth login` and follow the login URL it prints, as a user without
	 * a browser on this machine does. With `answer`, it runs at a terminal and
	 * answers the trust question.
	 */
	async function login(answer?: string) {
		const child = spawn(
			process.execPath,
			[
				// Only this test follows the login URL.
				"--import",
				BROWSER_STUB,
				...(answer === undefined ? [] : ["--import", FAKE_TTY]),
				cliEntry(),
				"auth",
				"login",
				idp.url,
			],
			{
				env: {
					...process.env,
					NO_COLOR: "1",
					C8CTL_DATA_DIR: dataDir,
					// A CI variable turns every question off.
					CI: "",
				},
				stdio: "pipe",
				timeout: 30_000,
			},
		);
		let output = "";
		let answered = false;
		let browsed = false;
		const read = (chunk: Buffer) => {
			output += chunk;
			if (answer !== undefined && !answered && output.includes("[y/N]")) {
				answered = true;
				child.stdin.end(answer);
			}
			const url = /^(http\S+\/authorize\?\S+)\r?\n/m.exec(output)?.[1];
			if (url && !browsed) {
				browsed = true;
				void idp.browse(url);
			}
		};
		child.stdout.on("data", read);
		child.stderr.on("data", read);
		const [status] = await once(child, "close");
		return { status, output };
	}

	test("an unknown issuer fails without a terminal, also with --yes and --insecure", async () => {
		for (const flags of [[], ["--yes"], ["--insecure"]]) {
			const result = await c8("auth", "login", idp.url, ...flags);
			assert.strictEqual(result.status, 1);
			assert.ok(result.stderr.includes("auth-hosts.json"), result.stderr);
			assert.ok(result.stderr.includes(idp.host), result.stderr);
		}
		assert.ok(!existsSync(join(dataDir, "auth-hosts.json")));
	});

	test("login, logout of a URL and logout of everything", async () => {
		await trust();
		const first = await login();
		assert.strictEqual(first.status, 0, first.output);
		assert.match(
			first.output,
			/Logged in to profile '127\.0\.0\.1-\d+' .* as demo/,
		);

		const logout = await c8("auth", "logout", idp.url);
		assert.strictEqual(logout.status, 0, logout.stderr);
		assert.deepStrictEqual(idp.revoked, ["refresh-1"]);
		const again = await c8("auth", "logout", idp.url);
		assert.strictEqual(again.status, 0, again.stderr);

		const second = await login();
		assert.strictEqual(second.status, 0, second.output);
		const all = await c8("auth", "logout");
		assert.strictEqual(all.status, 0, all.stderr);
		assert.deepStrictEqual(idp.revoked, ["refresh-1", "refresh-2"]);
	});

	test("at a terminal, declining the issuer saves nothing", async () => {
		const { status, output } = await login("\n");
		assert.strictEqual(status, 1, output);
		assert.ok(output.includes(`Issuer:    ${idp.url}`), output);
		assert.ok(output.includes(`Component: ${idp.host}`), output);
		assert.ok(!existsSync(join(dataDir, "auth-hosts.json")));
	});

	test("at a terminal, approving saves only that pair and logs in", async () => {
		const { status, output } = await login("y\n");
		assert.strictEqual(status, 0, output);
		assert.deepStrictEqual(
			JSON.parse(readFileSync(join(dataDir, "auth-hosts.json"), "utf-8")),
			{ allowedHosts: { [idp.url]: [idp.host] } },
		);
		assert.strictEqual((await listAuthLogins({}, ctx)).logins.length, 1);
	});

	test("a data directory that others can write to fails with the fix", async () => {
		await trust();
		chmodSync(dataDir, 0o775);
		const { status, output } = await login();
		if (process.platform === "win32") {
			// Windows has no such permission bits.
			assert.strictEqual(status, 0, output);
			return;
		}
		assert.strictEqual(status, 1, output);
		assert.ok(output.includes(`other users can write to ${dataDir}.`), output);
		assert.match(output, /chmod go-w/);
	});

	test("a dry run shows the target and changes nothing", async () => {
		const result = await c8("auth", "login", idp.url, "--dry-run");
		assert.strictEqual(result.status, 0, result.stderr);
		const info = JSON.parse(result.stdout);
		assert.strictEqual(info.command, "auth login");
		assert.strictEqual(new URL(info.url).origin, idp.url);
		assert.strictEqual(info.create, true);
	});

	test("a logout dry run never logs out, also when a profile appears meanwhile", async () => {
		await trust();
		await authLogin({ url: idp.url }, ctx);
		const file = join(dataDir, "profiles.json");
		const profiles = readFileSync(file, "utf-8");
		// Another process saves the profile after the CLI opened the file
		// `opens` times.
		const appearAfter = (opens: number) =>
			`data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const file = ${JSON.stringify(file)};
const { openSync } = fs;
let opens = 0;
fs.openSync = (path, ...rest) => {
	if (path === file && opens++ === ${opens}) {
		fs.writeFileSync(file, ${JSON.stringify(profiles)});
	}
	return openSync(path, ...rest);
};
syncBuiltinESMExports();
`)}`;
		for (const opens of [1, 2, 3, 4]) {
			rmSync(file, { force: true });
			await c8WithOptions(
				{
					nodeArgs: ["--import", appearAfter(opens)],
					env: { C8CTL_DATA_DIR: dataDir },
				},
				"auth",
				"logout",
				idp.url,
				"--dry-run",
			);
			assert.deepStrictEqual(idp.revoked, [], `after ${opens} opens`);
		}
		rmSync(file, { force: true });
		const missing = await c8("auth", "logout", idp.url, "--dry-run");
		assert.strictEqual(missing.status, 1);
		assert.match(missing.stderr, /No profile uses/);
	});

	test("several clients and several profiles name the flag that selects one", async () => {
		await trust();
		idp.clientIds = ["first", "second"];
		const clients = await c8("auth", "login", idp.url);
		assert.strictEqual(clients.status, 1);
		assert.match(clients.stderr, /first, second.*--client/);

		await saveProfile("one", idp.url);
		await saveProfile("two", idp.url);
		const profiles = await c8("auth", "logout", idp.url);
		assert.strictEqual(profiles.status, 1);
		assert.match(profiles.stderr, /one, two.*--profile/);
	});

	test("a corrupt login file is reported and kept", async () => {
		await trust();
		await authLogin({ url: idp.url }, ctx);
		const { logins } = await listAuthLogins({}, ctx);
		assert.strictEqual(logins.length, 1);
		const [file] = readdirSync(join(dataDir, "auth")).filter((f) =>
			f.endsWith(".json"),
		);
		writeFileSync(join(dataDir, "auth", file), "not json");
		const result = await c8("auth", "logout");
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /cannot be read/);
		assert.ok(existsSync(join(dataDir, "auth", file)));
	});

	test("each login that logout --json keeps has a stable error code", async () => {
		await trust();
		await authLogin({ url: `${idp.url}/a` }, ctx);
		await authLogin({ url: `${idp.url}/b` }, ctx);
		const auth = join(dataDir, "auth");
		const [corrupt, newer] = readdirSync(auth).filter((f) =>
			f.endsWith(".json"),
		);
		writeFileSync(join(auth, corrupt), "not json");
		// A file of a later version of the login client cannot be removed.
		const login = JSON.parse(readFileSync(join(auth, newer), "utf-8"));
		writeFileSync(
			join(auth, newer),
			JSON.stringify({ ...login, version: 999 }),
		);

		const { entries } = await authLogoutAll({}, ctx);
		const failed = entries.find((e) => e.status === "failed");
		assert.strictEqual(failed?.error.code, "auth-storage-failed");
		assert.strictEqual(failed.error.details?.authCode, "unsupported-version");

		const result = await c8("auth", "logout", "--json");
		assert.strictEqual(result.status, 1);
		const records = result.stderr
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepStrictEqual(
			records.map(({ status, code }) => ({ status, code })),
			[
				{ status: "error", code: "auth-storage-failed" },
				{ status: "error", code: "auth-storage-failed" },
			],
		);
	});
});
