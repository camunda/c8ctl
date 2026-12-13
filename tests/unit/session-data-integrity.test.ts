/**
 * session.json is written atomically (temp file + rename), both on an
 * explicit save and on the startup migration that records the active
 * profile's id, and a startup migration never overwrites a session.json
 * that another process changed after it was read.
 */

import assert from "node:assert";
import fs, {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
	addProfile,
	loadSessionState,
	saveSessionState,
} from "../../src/core/config.ts";

let dataDir: string;
let previousDataDir: string | undefined;
const sessionPath = () => join(dataDir, "session.json");
const tmpFiles = () => readdirSync(dataDir).filter((f) => f.endsWith(".tmp"));

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "c8ctl-session-"));
	previousDataDir = process.env.C8CTL_DATA_DIR;
	process.env.C8CTL_DATA_DIR = dataDir;
	addProfile({ name: "merlin", baseUrl: "http://merlin.local:8080/v2" });
});

afterEach(() => {
	mock.restoreAll();
	syncBuiltinESMExports();
	if (previousDataDir === undefined) delete process.env.C8CTL_DATA_DIR;
	else process.env.C8CTL_DATA_DIR = previousDataDir;
	rmSync(dataDir, { recursive: true, force: true });
});

/** A session that selects merlin without its id: startup migrates it. */
const writeUnmigratedSession = () =>
	writeFileSync(
		sessionPath(),
		JSON.stringify({ activeProfile: "merlin", outputMode: "text" }),
		"utf-8",
	);

describe("session data integrity", () => {
	test(
		"a session rewrite keeps the existing mode despite a restrictive umask",
		{ skip: platform() === "win32" },
		() => {
			saveSessionState({ activeProfile: "merlin", outputMode: "text" });
			chmodSync(sessionPath(), 0o640);
			const previous = process.umask(0o077);
			try {
				saveSessionState({ activeProfile: "merlin", outputMode: "json" });
			} finally {
				process.umask(previous);
			}
			assert.strictEqual(fs.statSync(sessionPath()).mode & 0o777, 0o640);
		},
	);

	test("a session save leaves no temp files", () => {
		saveSessionState({ activeProfile: "merlin", outputMode: "text" });
		assert.deepStrictEqual(tmpFiles(), []);
		assert.strictEqual(
			JSON.parse(readFileSync(sessionPath(), "utf-8")).activeProfile,
			"merlin",
		);
	});

	test("a startup migration records the id and leaves no temp files", () => {
		writeUnmigratedSession();
		loadSessionState();
		const saved = JSON.parse(readFileSync(sessionPath(), "utf-8"));
		assert.strictEqual(saved.activeProfile, "merlin");
		assert.strictEqual(typeof saved.activeProfileId, "string");
		assert.deepStrictEqual(tmpFiles(), []);
	});

	if (platform() !== "win32") {
		test("a session save replaces a read-only session.json (rename, not truncate)", () => {
			writeFileSync(sessionPath(), "{}", "utf-8");
			chmodSync(sessionPath(), 0o444);
			saveSessionState({ activeProfile: "merlin", outputMode: "text" });
			assert.strictEqual(
				JSON.parse(readFileSync(sessionPath(), "utf-8")).activeProfile,
				"merlin",
			);
			assert.deepStrictEqual(tmpFiles(), []);
		});

		test("a startup migration replaces a read-only session.json", () => {
			writeUnmigratedSession();
			chmodSync(sessionPath(), 0o444);
			loadSessionState();
			const saved = JSON.parse(readFileSync(sessionPath(), "utf-8"));
			assert.strictEqual(typeof saved.activeProfileId, "string");
			assert.deepStrictEqual(tmpFiles(), []);
		});
	}

	test("a startup migration does not overwrite a session.json changed after it was read", () => {
		writeUnmigratedSession();
		const concurrent = JSON.stringify({
			activeProfile: "local",
			outputMode: "json",
		});
		const realRead = fs.readFileSync;
		let sessionReads = 0;
		mock.method(fs, "readFileSync", (...args: Parameters<typeof realRead>) => {
			if (args[0] === sessionPath() && ++sessionReads === 2) {
				// Another process selects a profile between the read and the write.
				writeFileSync(sessionPath(), concurrent, "utf-8");
			}
			return realRead(...args);
		});
		syncBuiltinESMExports();
		loadSessionState();
		assert.ok(sessionReads >= 2, "the migration re-reads session.json");
		assert.strictEqual(readFileSync(sessionPath(), "utf-8"), concurrent);
		assert.deepStrictEqual(tmpFiles(), []);
	});
});
