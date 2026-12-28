/**
 * Unit tests for logger module
 */

import assert from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";
import { getLogger, Logger, sortTableData } from "../../src/core/logger.ts";
import { c8ctl } from "../../src/core/runtime.ts";

describe("Logger Module", () => {
	let consoleLogSpy: string[];
	let consoleErrorSpy: string[];
	let originalLog: typeof console.log;
	let originalError: typeof console.error;

	beforeEach(() => {
		consoleLogSpy = [];
		consoleErrorSpy = [];
		originalLog = console.log;
		originalError = console.error;

		console.log = (...args: unknown[]) => {
			consoleLogSpy.push(args.join(" "));
		};

		console.error = (...args: unknown[]) => {
			consoleErrorSpy.push(args.join(" "));
		};

		// Reset c8ctl runtime state
		c8ctl.outputMode = "text";
		c8ctl.activeProfile = undefined;
	});

	afterEach(() => {
		console.log = originalLog;
		console.error = originalError;
		c8ctl.quiet = undefined;
		c8ctl.fields = undefined;
		c8ctl.activeProfile = undefined;
		c8ctl.resolvedBaseUrl = undefined;
	});

	describe("Quiet mode", () => {
		for (const mode of ["text", "json"] as const) {
			describe(`in ${mode} mode`, () => {
				beforeEach(() => {
					c8ctl.outputMode = mode;
					c8ctl.quiet = true;
				});

				test("suppresses info and success messages", () => {
					const logger = new Logger();
					logger.info("status");
					logger.info("status", { stream: "stdout" });
					logger.success("done");
					assert.deepStrictEqual(consoleLogSpy, []);
					assert.deepStrictEqual(consoleErrorSpy, []);
				});

				test("a success with a key still emits the key", () => {
					const logger = new Logger();
					logger.success("Process instance created", "2251799813685249");
					const out = [...consoleLogSpy, ...consoleErrorSpy];
					assert.strictEqual(out.length, 1);
					assert.ok(out[0].includes("2251799813685249"));
					if (mode === "text") {
						assert.deepStrictEqual(consoleLogSpy, ["2251799813685249"]);
					} else {
						assert.deepStrictEqual(JSON.parse(consoleLogSpy[0]), {
							status: "success",
							message: "Process instance created",
							key: "2251799813685249",
						});
					}
				});

				test("still writes essential info messages", () => {
					const logger = new Logger();
					logger.info("the answer", { essential: true });
					assert.strictEqual(consoleLogSpy.length + consoleErrorSpy.length, 1);
					assert.ok(
						[...consoleLogSpy, ...consoleErrorSpy][0].includes("the answer"),
					);
				});

				test("still writes warnings and errors", () => {
					const logger = new Logger();
					logger.warn("careful");
					logger.error("broken", new Error("cause"));
					assert.ok(consoleErrorSpy.some((l) => l.includes("careful")));
					assert.ok(consoleErrorSpy.some((l) => l.includes("broken")));
				});

				test("still writes data output", () => {
					const logger = new Logger();
					logger.json({ key: 1 });
					logger.output("raw content");
					logger.table([{ Key: 1 }]);
					assert.ok(consoleLogSpy.some((l) => l.includes('"key"')));
					assert.ok(consoleLogSpy.some((l) => l.includes("raw content")));
					assert.ok(consoleLogSpy.join("\n").includes("Key"));
				});
			});
		}

		test("essential has no effect when quiet is off", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.info("plain");
			logger.info("essential", { essential: true });
			assert.deepStrictEqual(consoleLogSpy, ["plain", "essential"]);
		});
	});

	describe("Text Mode", () => {
		test("info outputs message in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.info("Test message");

			assert.strictEqual(consoleLogSpy.length, 1);
			assert.strictEqual(consoleLogSpy[0], "Test message");
		});

		test("success outputs with checkmark in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.success("Operation successful");

			assert.strictEqual(consoleLogSpy.length, 1);
			assert.ok(consoleLogSpy[0].includes("✓"));
			assert.ok(consoleLogSpy[0].includes("Operation successful"));
		});

		test("success outputs with key in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.success("Process created", "123456");

			assert.strictEqual(consoleLogSpy.length, 1);
			assert.ok(consoleLogSpy[0].includes("✓"));
			assert.ok(consoleLogSpy[0].includes("Process created"));
			assert.ok(consoleLogSpy[0].includes("[Key: 123456]"));
		});

		test("error outputs with X mark in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.error("Operation failed");

			assert.strictEqual(consoleErrorSpy.length, 1);
			assert.ok(consoleErrorSpy[0].includes("✗"));
			assert.ok(consoleErrorSpy[0].includes("Operation failed"));
		});

		test("warn outputs with warning symbol in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.warn("Something might be wrong");

			assert.strictEqual(consoleErrorSpy.length, 1);
			assert.ok(consoleErrorSpy[0].includes("⚠"));
			assert.ok(consoleErrorSpy[0].includes("Something might be wrong"));
		});

		test("error outputs with error object in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			const error = new Error("Something went wrong");
			logger.error("Operation failed", error);

			assert.strictEqual(consoleErrorSpy.length, 2);
			assert.ok(consoleErrorSpy[0].includes("✗"));
			assert.ok(consoleErrorSpy[0].includes("Operation failed"));
			assert.ok(consoleErrorSpy[1].includes("Something went wrong"));
		});

		test('error appends local cluster hint for "fetch failed" when profile is local', () => {
			c8ctl.outputMode = "text";
			c8ctl.activeProfile = "local";
			c8ctl.resolvedBaseUrl = "http://localhost:8080/v2";
			const logger = new Logger();
			const error = new Error("fetch failed");
			logger.error("Failed to list processes", error);

			// Should have: ✗ message, error message with URL, hint
			assert.strictEqual(consoleErrorSpy.length, 3);
			assert.ok(
				consoleErrorSpy[1].includes("http://localhost:8080/v2"),
				"Error should include the resolved URL",
			);
			assert.ok(consoleErrorSpy[2].includes("c8ctl start c8-cluster"));
		});

		test("error appends local cluster hint for ECONNREFUSED when profile is local", () => {
			c8ctl.outputMode = "text";
			c8ctl.activeProfile = "local";
			const logger = new Logger();
			const error = Object.assign(
				new Error("connect ECONNREFUSED 127.0.0.1:8080"),
				{ code: "ECONNREFUSED" },
			);
			logger.error("Failed", error);

			const hint = consoleErrorSpy.find((line) =>
				line.includes("c8ctl start c8-cluster"),
			);
			assert.ok(hint, "Expected a hint about starting the local cluster");
		});

		test("error does not append hint for non-connection errors", () => {
			c8ctl.outputMode = "text";
			c8ctl.activeProfile = "local";
			const logger = new Logger();
			logger.error("Validation failed", new Error("Bad request"));

			// No hint for non-connection errors
			const hint = consoleErrorSpy.find((line) =>
				line.includes("c8ctl start c8-cluster"),
			);
			assert.strictEqual(hint, undefined);
		});

		test("error does not append hint when profile is not local", () => {
			c8ctl.outputMode = "text";
			c8ctl.activeProfile = "prod";
			const logger = new Logger();
			const error = new Error("fetch failed");
			logger.error("Failed", error);

			const hint = consoleErrorSpy.find((line) =>
				line.includes("c8ctl start c8-cluster"),
			);
			assert.strictEqual(
				hint,
				undefined,
				"Hint should not appear for non-local profiles",
			);
		});

		test("error includes hint field in JSON mode for local cluster connection errors", () => {
			c8ctl.outputMode = "json";
			c8ctl.activeProfile = "local";
			c8ctl.resolvedBaseUrl = "http://localhost:8080/v2";
			const logger = new Logger();
			const error = new Error("fetch failed");
			logger.error("Failed", error);

			const output = JSON.parse(consoleErrorSpy[0]);
			assert.ok(output.hint, "Expected hint field in JSON error output");
			assert.ok(output.hint.includes("c8ctl start c8-cluster"));
			assert.strictEqual(
				output.url,
				"http://localhost:8080/v2",
				"Expected url field in JSON error output",
			);
		});

		test("table formats data as table in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			const data = [
				{ Name: "John", Age: 30, City: "NYC" },
				{ Name: "Jane", Age: 25, City: "LA" },
			];

			logger.table(data);

			assert.ok(consoleLogSpy.length > 0);
			const output = consoleLogSpy.join("\n");
			assert.ok(output.includes("Name"));
			assert.ok(output.includes("Age"));
			assert.ok(output.includes("City"));
			assert.ok(output.includes("John"));
			assert.ok(output.includes("Jane"));
		});

		test("table handles empty data in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.table([]);

			assert.strictEqual(consoleLogSpy.length, 1);
			assert.ok(consoleLogSpy[0].includes("No data to display"));
		});

		test("json outputs formatted JSON in text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			const data = { key: "value", nested: { data: 123 } };

			logger.json(data);

			assert.strictEqual(consoleLogSpy.length, 1);
			const output = JSON.parse(consoleLogSpy[0]);
			assert.deepStrictEqual(output, data);
		});
	});

	describe("JSON Mode", () => {
		test("info outputs JSON to stderr in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			logger.info("Test message");

			assert.strictEqual(consoleErrorSpy.length, 1);
			const output = JSON.parse(consoleErrorSpy[0]);
			assert.strictEqual(output.status, "info");
			assert.strictEqual(output.message, "Test message");
		});

		test("success outputs JSON to stderr in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			logger.success("Operation successful");

			assert.strictEqual(consoleErrorSpy.length, 1);
			const output = JSON.parse(consoleErrorSpy[0]);
			assert.strictEqual(output.status, "success");
			assert.strictEqual(output.message, "Operation successful");
		});

		test("success outputs JSON with key to stdout in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			logger.success("Process created", 123456);

			assert.deepStrictEqual(consoleErrorSpy, []);
			assert.deepStrictEqual(consoleLogSpy, [
				'{"status":"success","message":"Process created","key":123456}',
			]);
		});

		test("success with dataFollows keeps the key record on stderr in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			logger.success("Deployed", 123456, { dataFollows: true });

			assert.deepStrictEqual(consoleLogSpy, []);
			assert.deepStrictEqual(consoleErrorSpy, [
				'{"status":"success","message":"Deployed","key":123456}',
			]);
		});

		describe("--fields on a success record in JSON mode", () => {
			const whole = '{"status":"success","message":"Created","key":"3"}';
			const cases: readonly [name: string, fields: string[], out: string][] = [
				["a matching field", ["key"], '{"key":"3"}'],
				[
					"a different case",
					["KEY", "Status"],
					'{"status":"success","key":"3"}',
				],
				["fields without the key", ["status"], '{"status":"success"}'],
				["a known and an unknown field", ["key", "nope"], '{"key":"3"}'],
				["no matching field", ["processInstanceKey"], whole],
				["no matching dotted field", ["items.key"], whole],
				// The record is flat, so a path into one of its fields names nothing.
				["a dotted path into status", ["status.detail"], whole],
				["a dotted path into the key", ["key.value"], whole],
				// Matching ignores punctuation, but a dot is a path, not punctuation.
				["a dotted path that spells status", ["sta.tus"], whole],
				["a dotted path that spells the key", ["k.ey"], whole],
				["a field and a dotted path", ["key", "status.detail"], '{"key":"3"}'],
				["an empty list", [], whole],
			];
			for (const quiet of [false, true]) {
				for (const [name, fields, out] of cases) {
					test(`${name}${quiet ? " with --quiet" : ""}`, () => {
						c8ctl.outputMode = "json";
						c8ctl.quiet = quiet;
						c8ctl.fields = fields;
						new Logger().success("Created", "3");

						assert.deepStrictEqual(consoleLogSpy, [out]);
						assert.deepStrictEqual(consoleErrorSpy, []);
					});
				}
			}

			test("records on stderr stay whole", () => {
				c8ctl.outputMode = "json";
				c8ctl.fields = ["key"];
				const logger = new Logger();
				logger.success("Created", "3", { dataFollows: true });
				logger.success("Done");

				assert.deepStrictEqual(consoleLogSpy, []);
				assert.deepStrictEqual(consoleErrorSpy, [
					whole,
					'{"status":"success","message":"Done"}',
				]);
			});

			test("text mode ignores --fields", () => {
				c8ctl.fields = ["status"];
				const logger = new Logger();
				logger.success("Created", "3");
				c8ctl.quiet = true;
				logger.success("Created", "3");

				assert.deepStrictEqual(consoleLogSpy, ["✓ Created [Key: 3]", "3"]);
			});
		});

		test("dataFollows does not change text mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.success("Deployed", 123456, { dataFollows: true });

			assert.deepStrictEqual(consoleLogSpy, ["✓ Deployed [Key: 123456]"]);
			assert.deepStrictEqual(consoleErrorSpy, []);
		});

		test("error outputs JSON in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			logger.error("Operation failed");

			assert.strictEqual(consoleErrorSpy.length, 1);
			const output = JSON.parse(consoleErrorSpy[0]);
			assert.strictEqual(output.status, "error");
			assert.strictEqual(output.message, "Operation failed");
		});

		test("warn outputs JSON in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			logger.warn("Something might be wrong");

			assert.strictEqual(consoleErrorSpy.length, 1);
			const output = JSON.parse(consoleErrorSpy[0]);
			assert.strictEqual(output.status, "warning");
			assert.strictEqual(output.message, "Something might be wrong");
		});

		test("error outputs JSON with error details in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			const error = new Error("Something went wrong");
			logger.error("Operation failed", error);

			assert.strictEqual(consoleErrorSpy.length, 1);
			const output = JSON.parse(consoleErrorSpy[0]);
			assert.strictEqual(output.status, "error");
			assert.strictEqual(output.message, "Operation failed");
			assert.strictEqual(output.error, "Something went wrong");
			assert.ok(output.stack);
		});

		test("table outputs JSON array in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			const data = [
				{ Name: "John", Age: 30 },
				{ Name: "Jane", Age: 25 },
			];

			logger.table(data);

			assert.strictEqual(consoleLogSpy.length, 1);
			const output = JSON.parse(consoleLogSpy[0]);
			assert.deepStrictEqual(output, data);
		});

		test("json outputs compact JSON in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			const data = { key: "value", nested: { data: 123 } };

			logger.json(data);

			assert.strictEqual(consoleLogSpy.length, 1);
			const output = JSON.parse(consoleLogSpy[0]);
			assert.deepStrictEqual(output, data);
		});
	});

	describe("Mode Switching", () => {
		test("mode property switches output mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.success("Test");

			assert.strictEqual(consoleLogSpy.length, 1);
			assert.ok(consoleLogSpy[0].includes("✓"));

			consoleLogSpy = [];
			logger.mode = "json";
			// Setting logger.mode should update c8ctl.outputMode
			assert.strictEqual(c8ctl.outputMode, "json");
			logger.success("Test 2");

			assert.strictEqual(consoleErrorSpy.length, 1);
			const output = JSON.parse(consoleErrorSpy[0]);
			assert.strictEqual(output.status, "success");
		});

		test("mode property returns current mode", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			assert.strictEqual(logger.mode, "text");

			c8ctl.outputMode = "json";
			assert.strictEqual(logger.mode, "json");
		});
	});

	describe("Debug Mode", () => {
		test("debug outputs when debug is enabled", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.debugEnabled = true;
			logger.debug("Debug message", { key: "value" });

			assert.strictEqual(consoleErrorSpy.length, 1);
			assert.ok(consoleErrorSpy[0].includes("DEBUG"));
			assert.ok(consoleErrorSpy[0].includes("Debug message"));
		});

		test("debug does not output when debug is disabled", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			logger.debugEnabled = false;
			logger.debug("Debug message");

			assert.strictEqual(consoleErrorSpy.length, 0);
		});

		test("debug outputs JSON in JSON mode", () => {
			c8ctl.outputMode = "json";
			const logger = new Logger();
			logger.debugEnabled = true;
			logger.debug("Debug message", { key: "value" });

			assert.strictEqual(consoleErrorSpy.length, 1);
			const output = JSON.parse(consoleErrorSpy[0]);
			assert.strictEqual(output.level, "debug");
			assert.strictEqual(output.message, "Debug message");
			assert.ok(output.timestamp);
		});

		test("debugEnabled property can be set", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();
			assert.strictEqual(logger.debugEnabled, false);

			logger.debugEnabled = true;
			assert.strictEqual(logger.debugEnabled, true);
		});
	});

	describe("Singleton Logger", () => {
		test("getLogger returns singleton instance", () => {
			c8ctl.outputMode = "text";
			const logger1 = getLogger();
			const logger2 = getLogger();

			assert.strictEqual(logger1, logger2);
		});

		test("getLogger updates mode if provided", () => {
			c8ctl.outputMode = "text";
			const logger = getLogger();
			assert.strictEqual(logger.mode, "text");

			// getLogger with mode parameter should update c8ctl.outputMode
			getLogger("json");
			assert.strictEqual(c8ctl.outputMode, "json");
			assert.strictEqual(logger.mode, "json");
		});
	});

	describe("Custom LogWriter", () => {
		test("Logger uses defaultWriter by default", () => {
			c8ctl.outputMode = "text";
			const logger = new Logger();

			// defaultWriter should route log to console.log
			logger.info("Test message");
			assert.strictEqual(consoleLogSpy.length, 1);
			assert.strictEqual(consoleLogSpy[0], "Test message");

			// defaultWriter should route error to console.error
			logger.error("Error message");
			assert.strictEqual(consoleErrorSpy.length, 1);
			assert.ok(consoleErrorSpy[0].includes("Error message"));
		});

		test("Logger accepts custom writer", () => {
			c8ctl.outputMode = "text";
			const customLogOutput: string[] = [];
			const customErrorOutput: string[] = [];

			const customWriter = {
				log(...data: unknown[]): void {
					customLogOutput.push(data.join(" "));
				},
				error(...data: unknown[]): void {
					customErrorOutput.push(data.join(" "));
				},
			};

			const logger = new Logger(customWriter);

			logger.info("Custom info");
			logger.success("Custom success");
			logger.error("Custom error");

			// Verify custom writer was used instead of console
			assert.strictEqual(consoleLogSpy.length, 0);
			assert.strictEqual(consoleErrorSpy.length, 0);

			// Verify custom writer captured output
			assert.strictEqual(customLogOutput.length, 2);
			assert.ok(customLogOutput[0].includes("Custom info"));
			assert.ok(customLogOutput[1].includes("Custom success"));

			assert.strictEqual(customErrorOutput.length, 1);
			assert.ok(customErrorOutput[0].includes("Custom error"));
		});

		test("Custom writer receives all method calls", () => {
			c8ctl.outputMode = "text";
			const logCalls: unknown[][] = [];
			const errorCalls: unknown[][] = [];

			const trackingWriter = {
				log(...data: unknown[]): void {
					logCalls.push(data);
				},
				error(...data: unknown[]): void {
					errorCalls.push(data);
				},
			};

			const logger = new Logger(trackingWriter);

			logger.info("Info message");
			logger.success("Success message", 123);
			logger.table([{ id: 1, name: "Test" }]);
			logger.json({ key: "value" });
			logger.error("Error message", new Error("Failed"));
			logger.debugEnabled = true;
			logger.debug("Debug message", "arg1", "arg2");

			// Verify log calls: info(1) + success(1) + table(3: header, separator, row) + json(1) = 6
			assert.strictEqual(logCalls.length, 6, "Should have 6 log calls");

			// Verify error calls: error with Error object(2) + debug(1) = 3
			assert.strictEqual(errorCalls.length, 3, "Should have 3 error calls");
		});

		test("Custom writer can route everything to stderr", () => {
			c8ctl.outputMode = "text";

			// Simulate stderrWriter behavior
			const stderrWriter = {
				log(...data: unknown[]): void {
					console.error(...data);
				},
				error(...data: unknown[]): void {
					console.error(...data);
				},
			};

			const logger = new Logger(stderrWriter);

			logger.info("Info to stderr");
			logger.success("Success to stderr");
			logger.error("Error to stderr");

			// All output should go to console.error
			assert.strictEqual(
				consoleLogSpy.length,
				0,
				"Nothing should go to stdout",
			);
			assert.ok(consoleErrorSpy.length > 0, "Everything should go to stderr");

			const allErrors = consoleErrorSpy.join("\n");
			assert.ok(allErrors.includes("Info to stderr"));
			assert.ok(allErrors.includes("Success to stderr"));
			assert.ok(allErrors.includes("Error to stderr"));
		});

		test("Custom writer works with JSON mode", () => {
			c8ctl.outputMode = "json";
			const logOutput: string[] = [];
			const errorOutput: string[] = [];

			const customWriter = {
				log(...data: unknown[]): void {
					logOutput.push(String(data[0]));
				},
				error(...data: unknown[]): void {
					errorOutput.push(String(data[0]));
				},
			};

			const logger = new Logger(customWriter);

			logger.info("JSON info");
			logger.success("JSON success", 456);
			logger.error("JSON error");

			// a success with a key is data; info goes to stderr alongside error
			assert.strictEqual(logOutput.length, 1);
			assert.strictEqual(errorOutput.length, 2);
			const infoObj = JSON.parse(errorOutput[0]);
			assert.strictEqual(infoObj.status, "info");
			assert.strictEqual(infoObj.message, "JSON info");

			const successObj = JSON.parse(logOutput[0]);
			assert.strictEqual(successObj.status, "success");
			assert.strictEqual(successObj.key, 456);

			const errorObj = JSON.parse(errorOutput[1]);
			assert.strictEqual(errorObj.status, "error");
			assert.strictEqual(errorObj.message, "JSON error");
		});

		test("Custom writer handles debug with multiple arguments", () => {
			c8ctl.outputMode = "text";
			const errorCalls: unknown[][] = [];

			const trackingWriter = {
				log(..._data: unknown[]): void {},
				error(...data: unknown[]): void {
					errorCalls.push(data);
				},
			};

			const logger = new Logger(trackingWriter);
			logger.debugEnabled = true;

			logger.debug("Debug with args", { obj: "value" }, [1, 2, 3], "string");

			assert.strictEqual(errorCalls.length, 1);
			assert.ok(errorCalls[0].length > 1, "Should have multiple arguments");
			const firstArg = errorCalls[0][0];
			assert.ok(
				typeof firstArg === "string" && firstArg.includes("Debug with args"),
			);
		});
	});
});

describe("renderCell via table() — text mode cell rendering", () => {
	let logOutput: string[];
	let logger: Logger;

	beforeEach(() => {
		logOutput = [];
		const trackingWriter = {
			log(...data: unknown[]): void {
				logOutput.push(data.join(" "));
			},
			error(..._data: unknown[]): void {},
		};
		logger = new Logger(trackingWriter);
		c8ctl.outputMode = "text";
	});

	test("plain object cell is JSON-stringified", () => {
		logger.table([{ headers: { "x-foo": "bar", "x-count": 42 } }]);

		const rows = logOutput.slice(2); // skip header + separator
		assert.strictEqual(rows.length, 1);
		assert.ok(
			rows[0].includes('{"x-foo":"bar","x-count":42}'),
			`Expected JSON-stringified object in row, got: ${rows[0]}`,
		);
	});

	test("array cell is JSON-stringified", () => {
		logger.table([{ tags: ["a", "b", "c"] }]);

		const rows = logOutput.slice(2);
		assert.strictEqual(rows.length, 1);
		assert.ok(
			rows[0].includes('["a","b","c"]'),
			`Expected JSON-stringified array in row, got: ${rows[0]}`,
		);
	});

	test("null cell renders as empty string", () => {
		logger.table([{ value: null }]);

		const rows = logOutput.slice(2);
		assert.strictEqual(rows.length, 1);
		// null → empty → padded with spaces, so the row should not contain "null"
		assert.ok(
			!rows[0].includes("null"),
			`Expected empty cell, got: ${rows[0]}`,
		);
	});

	test("undefined cell renders as empty string", () => {
		logger.table([{ a: "x", b: undefined }]);

		const rows = logOutput.slice(2);
		assert.strictEqual(rows.length, 1);
		assert.ok(
			!rows[0].includes("undefined"),
			`Expected empty cell, got: ${rows[0]}`,
		);
	});

	test("string cell is passed through unchanged", () => {
		logger.table([{ name: "hello" }]);

		const rows = logOutput.slice(2);
		assert.strictEqual(rows.length, 1);
		assert.ok(
			rows[0].includes("hello"),
			`Expected 'hello' in row, got: ${rows[0]}`,
		);
	});

	test("number cell is converted via String()", () => {
		logger.table([{ count: 42 }]);

		const rows = logOutput.slice(2);
		assert.strictEqual(rows.length, 1);
		assert.ok(rows[0].includes("42"), `Expected '42' in row, got: ${rows[0]}`);
	});

	test("boolean cell is converted via String()", () => {
		logger.table([{ active: true }]);

		const rows = logOutput.slice(2);
		assert.strictEqual(rows.length, 1);
		assert.ok(
			rows[0].includes("true"),
			`Expected 'true' in row, got: ${rows[0]}`,
		);
	});

	test("column width accounts for JSON-stringified object length", () => {
		// Header "headers" is 7 chars; value {"x-foo":"bar"} is 15 chars → column must be ≥15
		logger.table([{ headers: { "x-foo": "bar" } }]);

		const header = logOutput[0];
		// The column header "headers" must be padded to at least the value width
		assert.ok(
			header.startsWith("headers"),
			`Header line should start with 'headers', got: ${header}`,
		);
		// The data row should contain the JSON without truncation
		const row = logOutput[2];
		assert.ok(
			row.includes('{"x-foo":"bar"}'),
			`Row should contain full JSON, got: ${row}`,
		);
	});
});

describe("sortTableData", () => {
	let warnMessages: string[];
	let logger: Logger;

	beforeEach(() => {
		warnMessages = [];
		const trackingWriter = {
			log(..._data: unknown[]): void {},
			error(...data: unknown[]): void {
				warnMessages.push(data.join(" "));
			},
		};
		logger = new Logger(trackingWriter);
		c8ctl.outputMode = "text";
	});

	test("returns original data when sortBy is undefined", () => {
		const data = [{ Name: "b" }, { Name: "a" }];
		const result = sortTableData(data, undefined, logger);
		assert.deepStrictEqual(result, data);
	});

	test("returns original data when data is empty", () => {
		const result = sortTableData([], "Name", logger);
		assert.deepStrictEqual(result, []);
	});

	test("sorts data by column (ascending)", () => {
		const data = [{ Name: "banana" }, { Name: "apple" }, { Name: "cherry" }];
		const result = sortTableData(data, "Name", logger);
		assert.deepStrictEqual(
			result.map((r) => r.Name),
			["apple", "banana", "cherry"],
		);
	});

	test("sorts data by column case-insensitively", () => {
		const data = [{ Name: "banana" }, { Name: "apple" }];
		const result = sortTableData(data, "name", logger);
		assert.deepStrictEqual(
			result.map((r) => r.Name),
			["apple", "banana"],
		);
	});

	test("does not mutate original array", () => {
		const data = [{ Name: "b" }, { Name: "a" }];
		const original = [...data];
		sortTableData(data, "Name", logger);
		assert.deepStrictEqual(data, original);
	});

	test("warns and returns original data when column not found", () => {
		const data = [{ Name: "b" }, { Name: "a" }];
		const result = sortTableData(data, "NonExistent", logger);
		assert.deepStrictEqual(result, data);
		assert.strictEqual(warnMessages.length, 1);
		assert.ok(warnMessages[0].includes("NonExistent"));
		assert.ok(warnMessages[0].includes("Name"));
		assert.ok(
			!warnMessages[0].includes("Warning: Warning:"),
			"Should not double-prefix warning",
		);
	});

	test("sorts numeric-looking strings numerically", () => {
		const data = [{ Version: "10" }, { Version: "2" }, { Version: "1" }];
		const result = sortTableData(data, "Version", logger);
		assert.deepStrictEqual(
			result.map((r) => r.Version),
			["1", "2", "10"],
		);
	});

	test("places null/undefined values last", () => {
		const data = [{ State: null }, { State: "ACTIVE" }, { State: undefined }];
		const result = sortTableData(data, "State", logger);
		assert.strictEqual(result[0].State, "ACTIVE");
	});

	test("sorts data descending when sortOrder is desc", () => {
		const data = [{ Name: "apple" }, { Name: "cherry" }, { Name: "banana" }];
		const result = sortTableData(data, "Name", logger, "desc");
		assert.deepStrictEqual(
			result.map((r) => r.Name),
			["cherry", "banana", "apple"],
		);
	});

	test("sorts numeric data descending when sortOrder is desc", () => {
		const data = [{ Version: "1" }, { Version: "10" }, { Version: "2" }];
		const result = sortTableData(data, "Version", logger, "desc");
		assert.deepStrictEqual(
			result.map((r) => r.Version),
			["10", "2", "1"],
		);
	});

	test("sorts ascending by default (explicit asc)", () => {
		const data = [{ Name: "banana" }, { Name: "apple" }, { Name: "cherry" }];
		const result = sortTableData(data, "Name", logger, "asc");
		assert.deepStrictEqual(
			result.map((r) => r.Name),
			["apple", "banana", "cherry"],
		);
	});

	test("places null/undefined last even in descending order", () => {
		const data = [
			{ State: null },
			{ State: "COMPLETED" },
			{ State: "ACTIVE" },
			{ State: undefined },
		];
		const result = sortTableData(data, "State", logger, "desc");
		assert.strictEqual(result[0].State, "COMPLETED");
		assert.strictEqual(result[1].State, "ACTIVE");
	});

	test("sorted output is serialized in order when table() is called in json mode", () => {
		const logMessages: string[] = [];
		const trackingWriter = {
			log(...data: unknown[]): void {
				logMessages.push(data.join(" "));
			},
			error(..._data: unknown[]): void {},
		};
		const jsonLogger = new Logger(trackingWriter);
		c8ctl.outputMode = "json";

		const data = [
			{ State: "COMPLETED" },
			{ State: "ACTIVE" },
			{ State: "CANCELED" },
		];
		const sorted = sortTableData(data, "State", jsonLogger);
		jsonLogger.table(sorted);

		assert.strictEqual(logMessages.length, 1);
		const parsed = JSON.parse(logMessages[0]);
		assert.deepStrictEqual(
			parsed.map((r: { State: string }) => r.State),
			["ACTIVE", "CANCELED", "COMPLETED"],
		);
	});

	test("warns with JSON-formatted message in json mode when column not found", () => {
		const warnJson: string[] = [];
		const trackingWriter = {
			log(..._data: unknown[]): void {},
			error(...data: unknown[]): void {
				warnJson.push(data.join(" "));
			},
		};
		const jsonLogger = new Logger(trackingWriter);
		c8ctl.outputMode = "json";

		const data = [{ Name: "b" }, { Name: "a" }];
		sortTableData(data, "Unknown", jsonLogger);

		assert.strictEqual(warnJson.length, 1);
		const parsed = JSON.parse(warnJson[0]);
		assert.strictEqual(parsed.status, "warning");
		assert.ok(parsed.message.includes("Unknown"));
	});
});

describe("sortTableData total order", () => {
	const logger = new Logger();
	const perms = [
		["10", "9", "8-rc"],
		["9", "8-rc", "10"],
		["8-rc", "10", "9"],
		["8-rc", "9", "10"],
	];
	for (const order of ["asc", "desc"] as const) {
		test(`mixed numeric/text column sorts the same for every input order (${order})`, () => {
			const results = perms.map((p) =>
				sortTableData(
					p.map((Name) => ({ Name })),
					"Name",
					logger,
					order,
				).map((r) => r.Name),
			);
			const expected =
				order === "asc" ? ["9", "10", "8-rc"] : ["8-rc", "10", "9"];
			for (const r of results) assert.deepStrictEqual(r, expected);
		});
	}

	test("null/undefined sort last and are consistent; blank is text, not 0", () => {
		const inputs = [
			[{ V: null }, { V: "1" }, { V: undefined }, { V: "" }, { V: "-1" }],
			[{ V: "" }, { V: undefined }, { V: "-1" }, { V: null }, { V: "1" }],
		];
		for (const input of inputs) {
			const out = sortTableData(input, "V", logger).map((r) => r.V);
			assert.deepStrictEqual(out.slice(0, 3), ["-1", "1", ""]);
			assert.ok(out.slice(3).every((v) => v === null || v === undefined));
		}
	});
});
