/**
 * The command registry is assembled from the group modules under
 * `src/framework/registry/`. Every module's commands must appear in
 * COMMAND_REGISTRY, in module order, and no verb may be declared twice.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	COMMAND_REGISTRY,
	COMMAND_REGISTRY_MODULES,
} from "../../src/framework/command-registry.ts";

describe("command registry modules", () => {
	test("every module's commands appear in COMMAND_REGISTRY", () => {
		for (const [name, commands] of Object.entries(COMMAND_REGISTRY_MODULES)) {
			for (const [verb, def] of Object.entries(commands)) {
				assert.strictEqual(
					Object.getOwnPropertyDescriptor(COMMAND_REGISTRY, verb)?.value,
					def,
					`${name}: ${verb} is missing from COMMAND_REGISTRY`,
				);
			}
		}
	});

	test("no verb is declared in two modules", () => {
		const seen = new Map<string, string>();
		for (const [name, commands] of Object.entries(COMMAND_REGISTRY_MODULES)) {
			for (const verb of Object.keys(commands)) {
				const other = seen.get(verb);
				assert.strictEqual(
					other,
					undefined,
					`${verb} is declared in both ${other} and ${name}`,
				);
				seen.set(verb, name);
			}
		}
	});

	test("COMMAND_REGISTRY holds exactly the modules' commands, in order", () => {
		const fromModules = Object.values(COMMAND_REGISTRY_MODULES).flatMap(
			(commands) => Object.keys(commands),
		);
		assert.deepStrictEqual(Object.keys(COMMAND_REGISTRY), fromModules);
	});
});
