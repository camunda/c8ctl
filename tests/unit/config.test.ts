/**
 * Unit tests for config module
 * Tests c8ctl profiles and read-only Modeler connections
 */

import assert from "node:assert";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	AUTH_TYPES,
	addProfile,
	connectionToClusterConfig,
	DEFAULT_PROFILE,
	DEFAULT_PROFILE_CONFIG,
	ensureDefaultProfile,
	getModelerDataDir,
	getProfile,
	getUserDataDir,
	isDefaultProfileRemoved,
	loadModelerConnections,
	loadProfiles,
	loadSessionState,
	type Profile,
	removeProfile,
	removeStoredProfile,
	resolveClusterConfig,
	saveProfiles,
	saveSessionState,
	setActiveProfile,
	setActiveTenant,
	setDefaultProfileRemoved,
	TARGET_TYPES,
} from "../../src/core/config.ts";
import { c8ctl } from "../../src/core/runtime.ts";

describe("Config Module", () => {
	test("getUserDataDir returns platform-specific path", () => {
		const dir = getUserDataDir();
		assert.ok(dir);
		assert.ok(dir.includes("c8ctl"));
	});

	test("getModelerDataDir returns platform-specific path", () => {
		const dir = getModelerDataDir();
		assert.ok(dir);
		assert.ok(dir.includes("camunda-modeler"));
	});

	describe("c8ctl Profile Management", () => {
		let testDataDir: string;
		let testModelerDir: string;
		let originalEnv: NodeJS.ProcessEnv;

		beforeEach(() => {
			// Create temporary test directories
			testDataDir = join(tmpdir(), `c8ctl-data-test-${Date.now()}`);
			testModelerDir = join(tmpdir(), `c8ctl-modeler-test-${Date.now()}`);
			mkdirSync(testDataDir, { recursive: true });
			mkdirSync(testModelerDir, { recursive: true });

			// Override directories for tests
			originalEnv = { ...process.env };
			process.env.C8CTL_DATA_DIR = testDataDir;
			process.env.C8CTL_MODELER_DIR = testModelerDir;
		});

		afterEach(() => {
			// Cleanup
			if (existsSync(testDataDir)) {
				rmSync(testDataDir, { recursive: true, force: true });
			}
			if (existsSync(testModelerDir)) {
				rmSync(testModelerDir, { recursive: true, force: true });
			}
			process.env = originalEnv;
			c8ctl.activeProfile = undefined;
		});

		test("loadProfiles returns empty array when no profiles exist", () => {
			const profiles = loadProfiles();
			assert.deepStrictEqual(profiles, []);
		});

		test("saveProfiles and loadProfiles work correctly", () => {
			const profiles: Profile[] = [
				{
					name: "local",
					baseUrl: "http://localhost:8080/v2",
				},
				{
					name: "prod",
					baseUrl: "https://prod.example.com/v2",
					username: "admin",
					password: "secret",
				},
			];

			saveProfiles(profiles);
			const loaded = loadProfiles();

			assert.strictEqual(loaded.length, 2);
			assert.strictEqual(loaded[0].name, "local");
			assert.strictEqual(loaded[1].name, "prod");
		});

		test("getProfile returns correct profile by name", () => {
			const profiles: Profile[] = [
				{
					name: "local",
					baseUrl: "http://localhost:8080/v2",
				},
				{
					name: "prod",
					baseUrl: "https://prod.example.com/v2",
				},
			];

			saveProfiles(profiles);
			const profile = getProfile("prod");

			assert.ok(profile);
			assert.strictEqual(profile.name, "prod");
			assert.strictEqual(profile.baseUrl, "https://prod.example.com/v2");
		});

		test("getProfile returns undefined for non-existent profile", () => {
			const profile = getProfile("nonexistent");
			assert.strictEqual(profile, undefined);
		});

		test("addProfile adds a new profile", () => {
			const profile: Profile = {
				name: "test",
				baseUrl: "http://test.com/v2",
			};

			addProfile(profile);
			const loaded = loadProfiles();

			assert.strictEqual(loaded.length, 1);
			assert.strictEqual(loaded[0].name, "test");
		});

		test("addProfile updates existing profile", () => {
			const profile1: Profile = {
				name: "test",
				baseUrl: "http://test.com/v2",
			};

			addProfile(profile1);

			const profile2: Profile = {
				name: "test",
				baseUrl: "http://updated.com/v2",
			};

			addProfile(profile2);
			const loaded = loadProfiles();

			assert.strictEqual(loaded.length, 1);
			assert.strictEqual(loaded[0].baseUrl, "http://updated.com/v2");
		});

		test("removeProfile removes a profile", () => {
			const profiles: Profile[] = [
				{
					name: "keep",
					baseUrl: "http://keep.com/v2",
				},
				{
					name: "remove",
					baseUrl: "http://remove.com/v2",
				},
			];

			saveProfiles(profiles);
			const removed = removeProfile("remove");

			assert.strictEqual(removed, true);
			const loaded = loadProfiles();
			assert.strictEqual(loaded.length, 1);
			assert.strictEqual(loaded[0].name, "keep");
		});

		test("removeProfile returns false for non-existent profile", () => {
			const removed = removeProfile("nonexistent");
			assert.strictEqual(removed, false);
		});

		test("removeProfile clears active session profile when it matches the removed profile", () => {
			addProfile({ name: "doomed", baseUrl: "http://doomed.com/v2" });
			setActiveProfile("doomed");
			assert.strictEqual(c8ctl.activeProfile, "doomed");

			const removed = removeProfile("doomed");
			assert.strictEqual(removed, true);
			assert.strictEqual(
				c8ctl.activeProfile,
				undefined,
				"Active profile should be cleared after deletion",
			);
		});

		test("removeProfile does not clear active session profile when a different profile is removed", () => {
			addProfile({ name: "keep-active", baseUrl: "http://keep.com/v2" });
			addProfile({ name: "remove-other", baseUrl: "http://other.com/v2" });
			setActiveProfile("keep-active");

			const removed = removeProfile("remove-other");
			assert.strictEqual(removed, true);
			assert.strictEqual(
				c8ctl.activeProfile,
				"keep-active",
				"Active profile should be unchanged",
			);
		});

		// ─── headers / exactBaseUrl (#547) ───────────────────────────────────

		test("addProfile and loadProfiles round-trip headers and exactBaseUrl", () => {
			addProfile({
				name: "gateway",
				baseUrl: "https://gateway.example.com/camunda-api",
				headers: { "X-Api-Key": "secret" },
				exactBaseUrl: true,
			});

			const loaded = getProfile("gateway");
			assert.ok(loaded);
			assert.deepStrictEqual(loaded.headers, { "X-Api-Key": "secret" });
			assert.strictEqual(loaded.exactBaseUrl, true);
		});

		test("a profile without headers/exactBaseUrl round-trips them as undefined", () => {
			addProfile({ name: "plain", baseUrl: "http://plain.com/v2" });

			const loaded = getProfile("plain");
			assert.ok(loaded);
			assert.strictEqual(loaded.headers, undefined);
			assert.strictEqual(loaded.exactBaseUrl, undefined);
		});

		test("resolveClusterConfig carries a profile's headers and exactBaseUrl through", () => {
			addProfile({
				name: "gateway",
				baseUrl: "https://gateway.example.com/camunda-api",
				headers: { "X-Api-Key": "secret" },
				exactBaseUrl: true,
			});

			const config = resolveClusterConfig("gateway");
			assert.deepStrictEqual(config.headers, { "X-Api-Key": "secret" });
			assert.strictEqual(config.exactBaseUrl, true);
		});

		test("resolveClusterConfig leaves headers/exactBaseUrl undefined for a plain profile", () => {
			addProfile({ name: "plain", baseUrl: "http://plain.com/v2" });

			const config = resolveClusterConfig("plain");
			assert.strictEqual(config.headers, undefined);
			assert.strictEqual(config.exactBaseUrl, undefined);
		});
	});

	// Simplified tests for now - we'll expand later if needed
	describe("Modeler Connection Management", () => {
		test("loadModelerConnections returns empty array when no settings exist", () => {
			const connections = loadModelerConnections();
			assert.ok(Array.isArray(connections));
		});
	});

	describe("Credentials", () => {
		let originalEnv: NodeJS.ProcessEnv;

		beforeEach(() => {
			originalEnv = { ...process.env };
			// Clear c8ctl session
			c8ctl.activeProfile = undefined;
		});

		afterEach(() => {
			process.env = originalEnv;
			c8ctl.activeProfile = undefined;
		});

		test("resolveClusterConfig reads all OAuth config from environment variables", () => {
			process.env.CAMUNDA_BASE_URL = "https://test.camunda.io";
			process.env.CAMUNDA_CLIENT_ID = "test-client-id";
			process.env.CAMUNDA_CLIENT_SECRET = "test-secret";
			process.env.CAMUNDA_TOKEN_AUDIENCE = "test-audience";
			process.env.CAMUNDA_OAUTH_URL = "https://oauth.example.com/token";
			process.env.CAMUNDA_OAUTH_SCOPE = "api://my-app/.default";

			const config = resolveClusterConfig();

			assert.strictEqual(config.baseUrl, "https://test.camunda.io");
			assert.strictEqual(config.clientId, "test-client-id");
			assert.strictEqual(config.clientSecret, "test-secret");
			assert.strictEqual(config.audience, "test-audience");
			assert.strictEqual(config.oAuthUrl, "https://oauth.example.com/token");
			assert.strictEqual(config.scope, "api://my-app/.default");
		});

		test("resolveClusterConfig reads basic auth config from environment variables", () => {
			process.env.CAMUNDA_BASE_URL = "https://test.camunda.io";
			process.env.CAMUNDA_USERNAME = "test-user";
			process.env.CAMUNDA_PASSWORD = "test-password";

			const config = resolveClusterConfig();

			assert.strictEqual(config.baseUrl, "https://test.camunda.io");
			assert.strictEqual(config.username, "test-user");
			assert.strictEqual(config.password, "test-password");
		});

		test("resolveClusterConfig falls back to localhost with demo credentials", () => {
			// Clear all env vars
			delete process.env.CAMUNDA_BASE_URL;
			delete process.env.CAMUNDA_CLIENT_ID;
			delete process.env.CAMUNDA_CLIENT_SECRET;
			delete process.env.CAMUNDA_TOKEN_AUDIENCE;
			delete process.env.CAMUNDA_OAUTH_URL;
			delete process.env.CAMUNDA_OAUTH_SCOPE;
			delete process.env.CAMUNDA_USERNAME;
			delete process.env.CAMUNDA_PASSWORD;

			const config = resolveClusterConfig();

			assert.strictEqual(config.baseUrl, "http://localhost:8080/v2");
			assert.strictEqual(config.username, "demo");
			assert.strictEqual(config.password, "demo");
		});

		test("connectionToClusterConfig keeps cloud audience optional", () => {
			const config = connectionToClusterConfig({
				id: "cloud-1",
				targetType: TARGET_TYPES.CAMUNDA_CLOUD,
				camundaCloudClusterUrl: "https://jfk-1.zeebe.camunda.io/cluster-id",
				camundaCloudClientId: "client-id",
				camundaCloudClientSecret: "client-secret",
			});

			assert.strictEqual(
				config.baseUrl,
				"https://jfk-1.zeebe.camunda.io/cluster-id",
			);
			assert.strictEqual(config.clientId, "client-id");
			assert.strictEqual(config.clientSecret, "client-secret");
			assert.strictEqual(config.audience, undefined);
			assert.strictEqual(
				config.oAuthUrl,
				"https://login.cloud.camunda.io/oauth/token",
			);
		});

		test("connectionToClusterConfig preserves explicit cloud audience", () => {
			const config = connectionToClusterConfig({
				id: "cloud-2",
				targetType: TARGET_TYPES.CAMUNDA_CLOUD,
				camundaCloudClusterUrl: "https://jfk-1.zeebe.camunda.io/cluster-id",
				camundaCloudClientId: "client-id",
				camundaCloudClientSecret: "client-secret",
				audience: "zeebe.camunda.io",
			});

			assert.strictEqual(config.audience, "zeebe.camunda.io");
		});

		test("connectionToClusterConfig preserves explicit OAuth scope (self-hosted)", () => {
			const config = connectionToClusterConfig({
				id: "self-hosted-1",
				targetType: TARGET_TYPES.SELF_HOSTED,
				contactPoint: "http://localhost:8080/v2",
				authType: AUTH_TYPES.OAUTH,
				clientId: "client-id",
				clientSecret: "client-secret",
				scope: "api://my-app/.default",
			});

			assert.strictEqual(config.scope, "api://my-app/.default");
		});
	});

	describe("Default profile", () => {
		let testDataDir: string;
		let originalEnv: NodeJS.ProcessEnv;

		beforeEach(() => {
			testDataDir = join(tmpdir(), `c8ctl-data-default-${Date.now()}`);
			mkdirSync(testDataDir, { recursive: true });
			originalEnv = { ...process.env };
			process.env.C8CTL_DATA_DIR = testDataDir;
			c8ctl.activeProfile = undefined;
		});

		afterEach(() => {
			if (existsSync(testDataDir)) {
				rmSync(testDataDir, { recursive: true, force: true });
			}
			process.env = originalEnv;
			c8ctl.activeProfile = undefined;
		});

		test('DEFAULT_PROFILE constant is "local"', () => {
			assert.strictEqual(DEFAULT_PROFILE, "local");
		});

		test("DEFAULT_PROFILE_CONFIG has localhost defaults", () => {
			assert.strictEqual(DEFAULT_PROFILE_CONFIG.name, "local");
			assert.strictEqual(
				DEFAULT_PROFILE_CONFIG.baseUrl,
				"http://localhost:8080/v2",
			);
			assert.strictEqual(DEFAULT_PROFILE_CONFIG.username, "demo");
			assert.strictEqual(DEFAULT_PROFILE_CONFIG.password, "demo");
		});

		test("ensureDefaultProfile creates the local profile when it does not exist", () => {
			assert.strictEqual(getProfile("local"), undefined);
			ensureDefaultProfile();
			const profile = getProfile("local");
			assert.ok(profile);
			assert.strictEqual(profile.baseUrl, "http://localhost:8080/v2");
			assert.strictEqual(profile.username, "demo");
		});

		test("ensureDefaultProfile does not overwrite a user-configured local profile", () => {
			addProfile({
				name: "local",
				baseUrl: "http://custom:9090/v2",
				username: "admin",
				password: "admin",
			});
			ensureDefaultProfile();
			const profile = getProfile("local");
			assert.ok(profile);
			assert.strictEqual(profile.baseUrl, "http://custom:9090/v2");
			assert.strictEqual(profile.username, "admin");
		});

		test("a malformed state.json skips seeding instead of reseeding", () => {
			writeFileSync(join(testDataDir, "state.json"), "{not json");
			ensureDefaultProfile();
			assert.strictEqual(getProfile("local"), undefined);
			assert.throws(() => isDefaultProfileRemoved(), /not valid JSON/);
			// A later remove/add repairs it atomically.
			addProfile({ ...DEFAULT_PROFILE_CONFIG });
			assert.strictEqual(isDefaultProfileRemoved(), false);
		});

		test("a dangling state.json symlink skips seeding instead of reseeding", {
			skip: process.platform === "win32" ? "symlinks need privileges" : false,
		}, () => {
			symlinkSync(
				join(testDataDir, "missing.json"),
				join(testDataDir, "state.json"),
			);
			assert.throws(() => isDefaultProfileRemoved(), /cannot read/);
			ensureDefaultProfile();
			assert.strictEqual(getProfile("local"), undefined);
		});

		test("a FIFO at state.json does not hang startup", {
			skip: process.platform === "win32",
		}, () => {
			execFileSync("mkfifo", [join(testDataDir, "state.json")]);
			ensureDefaultProfile();
			assert.strictEqual(getProfile("local"), undefined);
		});

		test("a removed local profile stays removed across later commands", () => {
			ensureDefaultProfile();
			assert.ok(getProfile("local"));
			assert.strictEqual(removeProfile("local"), true);
			assert.strictEqual(isDefaultProfileRemoved(), true);
			// Any later command runs ensureDefaultProfile via loadSessionState.
			loadSessionState();
			ensureDefaultProfile();
			assert.strictEqual(getProfile("local"), undefined);
			assert.ok(
				!readFileSync(join(testDataDir, "profiles.json"), "utf-8").includes(
					'"local"',
				),
			);
			// Resolution falls back to the built-in default, in memory only.
			delete process.env.CAMUNDA_BASE_URL;
			delete process.env.CAMUNDA_REST_ADDRESS;
			delete process.env.ZEEBE_REST_ADDRESS;
			const config = resolveClusterConfig();
			assert.strictEqual(config.baseUrl, "http://localhost:8080/v2");
			assert.strictEqual(getProfile("local"), undefined);
		});

		test("add profile local clears the removal tombstone", () => {
			ensureDefaultProfile();
			removeProfile("local");
			assert.strictEqual(isDefaultProfileRemoved(), true);
			addProfile({ name: "local", baseUrl: "http://custom:9090/v2" });
			assert.strictEqual(isDefaultProfileRemoved(), false);
			removeProfile("local");
			addProfile({ name: "local", baseUrl: "http://custom:9090/v2" });
			ensureDefaultProfile();
			assert.strictEqual(getProfile("local")?.baseUrl, "http://custom:9090/v2");
		});

		test("removing local writes the tombstone before deleting the profile", () => {
			ensureDefaultProfile();
			// Make state.json unwritable: a directory squats its path.
			mkdirSync(join(testDataDir, "state.json"));
			assert.throws(() => removeProfile("local"));
			// The failed tombstone write left the profile in place, so a retry can repair it.
			assert.ok(getProfile("local"));
			rmSync(join(testDataDir, "state.json"), { recursive: true });
			assert.strictEqual(removeProfile("local"), true);
			assert.strictEqual(isDefaultProfileRemoved(), true);
		});

		test("adding local clears the tombstone before saving the profile", () => {
			ensureDefaultProfile();
			removeProfile("local");
			// Make state.json unwritable: a directory squats its path.
			rmSync(join(testDataDir, "state.json"));
			mkdirSync(join(testDataDir, "state.json"));
			assert.throws(() =>
				addProfile({ name: "local", baseUrl: "http://custom:9090/v2" }),
			);
			// The failed tombstone clear left nothing saved, so a retry does not
			// hit profile-exists.
			assert.strictEqual(getProfile("local"), undefined);
			rmSync(join(testDataDir, "state.json"), { recursive: true });
			addProfile({ name: "local", baseUrl: "http://custom:9090/v2" });
			assert.strictEqual(getProfile("local")?.baseUrl, "http://custom:9090/v2");
			assert.strictEqual(isDefaultProfileRemoved(), false);
		});

		test("seeding does not recreate local once its tombstone is written", () => {
			// The interleaving a concurrent remove produces: tombstone present,
			// 'local' already gone from profiles.json.
			ensureDefaultProfile();
			setDefaultProfileRemoved(true);
			removeStoredProfile("local");
			ensureDefaultProfile();
			assert.strictEqual(getProfile("local"), undefined);
		});

		test("state.json is written atomically, with no temp files left", () => {
			setDefaultProfileRemoved(true);
			assert.deepStrictEqual(
				JSON.parse(readFileSync(join(testDataDir, "state.json"), "utf-8")),
				{ defaultProfileRemoved: true },
			);
			assert.deepStrictEqual(
				readdirSync(testDataDir).filter((f) => f.endsWith(".tmp")),
				[],
			);
		});

		test("a fresh install still seeds the local profile", () => {
			assert.strictEqual(existsSync(join(testDataDir, "profiles.json")), false);
			loadSessionState();
			assert.strictEqual(isDefaultProfileRemoved(), false);
			assert.strictEqual(
				getProfile("local")?.baseUrl,
				"http://localhost:8080/v2",
			);
		});

		test("a corrupt profiles.json is never overwritten by default seeding", () => {
			const path = join(testDataDir, "profiles.json");
			writeFileSync(path, "{ not json", "utf-8");
			try {
				ensureDefaultProfile();
			} catch {
				// a read error may surface; the file must survive either way
			}
			assert.strictEqual(readFileSync(path, "utf-8"), "{ not json");
		});

		test("loadSessionState does not set activeProfile when no session file exists", () => {
			const state = loadSessionState();
			assert.strictEqual(state.activeProfile, undefined);
			assert.strictEqual(c8ctl.activeProfile, undefined);
		});

		test("loadSessionState creates local profile in profiles.json", () => {
			assert.strictEqual(getProfile("local"), undefined);
			loadSessionState();
			const profile = getProfile("local");
			assert.ok(profile, "local profile should be created by loadSessionState");
			assert.strictEqual(profile.baseUrl, "http://localhost:8080/v2");
		});

		test("loadSessionState leaves activeProfile undefined when session file has null activeProfile", () => {
			const sessionPath = join(testDataDir, "session.json");
			writeFileSync(
				sessionPath,
				JSON.stringify({ activeProfile: null, outputMode: "text" }),
				"utf-8",
			);

			const state = loadSessionState();
			assert.strictEqual(state.activeProfile, undefined);
			assert.strictEqual(c8ctl.activeProfile, undefined);
		});

		test("loadSessionState preserves an explicitly-set profile", () => {
			const sessionPath = join(testDataDir, "session.json");
			writeFileSync(
				sessionPath,
				JSON.stringify({ activeProfile: "prod", outputMode: "text" }),
				"utf-8",
			);

			const state = loadSessionState();
			assert.strictEqual(state.activeProfile, "prod");
			assert.strictEqual(c8ctl.activeProfile, "prod");
		});

		test("resolveClusterConfig falls back to manifested local profile when no env vars set", () => {
			// After loadSessionState, the local profile exists but activeProfile is undefined
			loadSessionState();
			delete process.env.CAMUNDA_BASE_URL;
			delete process.env.CAMUNDA_CLIENT_ID;
			delete process.env.CAMUNDA_USERNAME;

			const config = resolveClusterConfig();
			assert.strictEqual(config.baseUrl, "http://localhost:8080/v2");
			assert.strictEqual(config.username, "demo");
		});

		test("resolveClusterConfig prefers env vars over default local profile", () => {
			// activeProfile is undefined → env vars should win over the default 'local' profile
			loadSessionState();
			process.env.CAMUNDA_BASE_URL = "https://env-cluster.example.com";

			const config = resolveClusterConfig();
			assert.strictEqual(config.baseUrl, "https://env-cluster.example.com");
		});

		test("resolveClusterConfig prefers explicitly-selected profile over env vars", () => {
			// When user explicitly does `c8ctl use profile local`, env vars should NOT win
			addProfile({
				name: "local",
				baseUrl: "http://localhost:9000/v2",
				username: "admin",
				password: "admin",
			});
			c8ctl.activeProfile = "local";
			process.env.CAMUNDA_BASE_URL = "https://env-cluster.example.com";

			const config = resolveClusterConfig();
			assert.strictEqual(config.baseUrl, "http://localhost:9000/v2");
			assert.strictEqual(config.username, "admin");
		});
	});

	describe("Active profile id", () => {
		let testDataDir: string;
		let originalEnv: NodeJS.ProcessEnv;

		beforeEach(() => {
			testDataDir = join(tmpdir(), `c8ctl-data-session-id-${Date.now()}`);
			mkdirSync(testDataDir, { recursive: true });
			originalEnv = { ...process.env };
			process.env.C8CTL_DATA_DIR = testDataDir;
			c8ctl.activeProfile = undefined;
		});

		afterEach(() => {
			if (existsSync(testDataDir)) {
				rmSync(testDataDir, { recursive: true, force: true });
			}
			process.env = originalEnv;
			c8ctl.activeProfile = undefined;
		});

		const writeSession = (session: object) =>
			writeFileSync(
				join(testDataDir, "session.json"),
				JSON.stringify({ outputMode: "text", ...session }),
				"utf-8",
			);

		const readSession = (): Record<string, unknown> =>
			JSON.parse(readFileSync(join(testDataDir, "session.json"), "utf-8"));

		const renameProfile = (from: string, to: string) =>
			saveProfiles(
				loadProfiles().map((profile) =>
					profile.name === from ? { ...profile, name: to } : profile,
				),
			);

		test("use profile stores the profile's id", () => {
			addProfile({ name: "prod", baseUrl: "https://prod.example.com" });

			setActiveProfile("prod");

			assert.deepStrictEqual(
				{
					activeProfile: readSession().activeProfile,
					activeProfileId: readSession().activeProfileId,
				},
				{ activeProfile: "prod", activeProfileId: getProfile("prod")?.id },
			);
		});

		test("a renamed profile stays active under its new name", () => {
			addProfile({ name: "prod", baseUrl: "https://prod.example.com" });
			setActiveProfile("prod");
			renameProfile("prod", "Production EU");

			loadSessionState();

			assert.strictEqual(c8ctl.activeProfile, "Production EU");
			assert.strictEqual(readSession().activeProfile, "Production EU");
		});

		test("the session follows its profile, not a profile that took over its name", () => {
			addProfile({ name: "prod", baseUrl: "https://prod.example.com" });
			addProfile({ name: "staging", baseUrl: "https://staging.example.com" });
			setActiveProfile("prod");
			renameProfile("prod", "prod-old");
			renameProfile("staging", "prod");

			loadSessionState();

			assert.strictEqual(c8ctl.activeProfile, "prod-old");
		});

		test("a save after loading keeps the loaded profile when names swap", () => {
			addProfile({ name: "prod", baseUrl: "https://prod.example.com" });
			addProfile({ name: "staging", baseUrl: "https://staging.example.com" });
			setActiveProfile("prod");
			const id = readSession().activeProfileId;
			loadSessionState();
			renameProfile("prod", "Production EU");
			renameProfile("staging", "prod");

			setActiveTenant("tenant-a");

			assert.strictEqual(readSession().activeProfileId, id);
			assert.strictEqual(readSession().activeProfile, "Production EU");
			assert.strictEqual(c8ctl.activeProfile, "Production EU");
		});

		test("selecting a profile by name after a swap takes that profile", () => {
			addProfile({ name: "prod", baseUrl: "https://prod.example.com" });
			addProfile({ name: "staging", baseUrl: "https://staging.example.com" });
			setActiveProfile("prod");
			loadSessionState();
			renameProfile("prod", "Production EU");
			renameProfile("staging", "prod");

			setActiveProfile("prod");

			assert.strictEqual(readSession().activeProfileId, getProfile("prod")?.id);
		});

		test("a session without an id resolves by name and gets the id", () => {
			addProfile({ name: "prod", baseUrl: "https://prod.example.com" });
			writeSession({ activeProfile: "prod" });

			loadSessionState();

			assert.strictEqual(c8ctl.activeProfile, "prod");
			assert.strictEqual(readSession().activeProfileId, getProfile("prod")?.id);
		});

		test("a session whose profile was removed resolves by name", () => {
			writeSession({ activeProfile: "prod", activeProfileId: "removed-id" });
			addProfile({ name: "prod", baseUrl: "https://new-prod.example.com" });

			loadSessionState();

			assert.strictEqual(c8ctl.activeProfile, "prod");
			assert.strictEqual(readSession().activeProfileId, getProfile("prod")?.id);
		});

		test("an id several profiles have resolves by name", () => {
			saveProfiles([
				{ id: "copied", name: "prod", baseUrl: "https://prod.example.com" },
				{
					id: "copied",
					name: "staging",
					baseUrl: "https://staging.example.com",
				},
			]);
			writeSession({ activeProfile: "staging", activeProfileId: "copied" });

			loadSessionState();

			assert.strictEqual(c8ctl.activeProfile, "staging");
		});

		test("an id several profiles have is not kept, so removing one doesn't switch to the other", () => {
			saveProfiles([
				{ id: "copied", name: "prod", baseUrl: "https://prod.example.com" },
				{
					id: "copied",
					name: "staging",
					baseUrl: "https://staging.example.com",
				},
			]);
			writeSession({ activeProfile: "staging", activeProfileId: "copied" });
			loadSessionState();
			assert.strictEqual(readSession().activeProfileId, null);

			setActiveProfile("staging");
			assert.strictEqual(readSession().activeProfileId, null);

			saveProfiles(loadProfiles().filter((p) => p.name !== "staging"));
			loadSessionState();

			assert.strictEqual(c8ctl.activeProfile, "staging");
		});

		test("a save with no profile selected never selects one with an empty id", () => {
			saveProfiles([
				{ id: "", name: "empty", baseUrl: "https://empty.example.com" },
			]);
			writeSession({});
			loadSessionState();

			setActiveTenant("tenant-a");

			assert.strictEqual(c8ctl.activeProfile, undefined);
			assert.strictEqual(readSession().activeProfile ?? undefined, undefined);
		});

		test("loading keeps the id when the profiles can't be read", () => {
			addProfile({ name: "prod", baseUrl: "https://prod.example.com" });
			setActiveProfile("prod");
			const id = readSession().activeProfileId;
			writeFileSync(join(testDataDir, "profiles.json"), "{", "utf-8");

			loadSessionState();

			assert.strictEqual(readSession().activeProfileId, id);
		});

		test("saving keeps the id when the profiles can't be read", () => {
			addProfile({ name: "prod", baseUrl: "https://prod.example.com" });
			setActiveProfile("prod");
			const id = readSession().activeProfileId;
			writeFileSync(join(testDataDir, "profiles.json"), "{", "utf-8");

			saveSessionState();

			assert.strictEqual(readSession().activeProfileId, id);
		});

		test("a profile without an id is stored by name only", () => {
			saveProfiles([{ name: "legacy", baseUrl: "https://legacy.example.com" }]);

			setActiveProfile("legacy");

			assert.strictEqual(readSession().activeProfile, "legacy");
			assert.strictEqual(readSession().activeProfileId, null);
		});
	});
});
