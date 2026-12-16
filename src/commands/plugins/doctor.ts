import { upgradeCommand } from "../../core/index.ts";
import {
	defineCommand,
	getLoadedPluginSummaries,
	getPluginCollisions,
	getPluginFlagCollisions,
	getPluginIncompatibilities,
} from "../../framework/index.ts";

/**
 * Doctor — surface plugin-loading collisions detected at startup
 * (#363). The loader applies first-registration-wins for both
 * plugin-name collisions (two packages sharing `package.json#name`)
 * and command-name collisions (two plugins exporting the same
 * command). Both are logged at warn level when they happen, but a
 * user who didn't see those warnings has no way to discover what was
 * dropped. `c8ctl doctor plugin` re-renders that diagnostic on
 * demand.
 *
 * The output is two sections:
 *   1. Loaded plugins, with the command names that survived
 *      duplicate-name rejection.
 *   2. Detected collisions, with kind, winner, loser, and (for
 *      command-name collisions) the affected command.
 *
 * Exit code is always 0 — the doctor reports state, it doesn't
 * enforce policy. Returning non-zero would interfere with scripted
 * use (e.g. piping into `jq` under `--json`).
 */
export const doctorPluginCommand = defineCommand(
	"doctor",
	"plugin",
	async (ctx, _flags, _args) => {
		const { logger } = ctx;
		// The text report is the command's answer, so --quiet keeps it.
		const say = (message: string) => logger.info(message, { essential: true });

		const loaded = getLoadedPluginSummaries();
		const collisions = getPluginCollisions();
		const incompatible = getPluginIncompatibilities();
		const flagCollisions = getPluginFlagCollisions();

		if (logger.mode === "json") {
			logger.json({ loaded, collisions, incompatible, flagCollisions });
			return;
		}

		if (loaded.length === 0) {
			say("No plugins loaded.");
		} else {
			say(`Loaded plugins (${loaded.length}):`);
			logger.table(
				loaded.map((p) => ({
					Plugin: p.name,
					Commands: p.commands.length === 0 ? "(none)" : p.commands.join(", "),
					Requires: p.requires ?? "—",
				})),
			);
		}

		if (incompatible.length > 0) {
			say("");
			say(`Incompatible with this c8ctl (${incompatible.length}):`);
			logger.table(
				incompatible.map((i) => ({
					Plugin: i.plugin,
					Version: i.pluginVersion,
					Requires: i.required,
					Running: i.running,
				})),
			);
			say("");
			say(
				"These plugins are installed and still listed in help, but their commands refuse to run: " +
					"the c8ctl they declare (engines.c8ctl) is not the one you have. If one of their command " +
					"names appears above under a different plugin, that plugin has taken it over and it works.",
			);
			say(
				`To resolve: upgrade c8ctl with ${upgradeCommand("latest")} Or install a plugin ` +
					"release that supports this version. See docs/plugins.md for the requirement contract.",
			);
		}

		// Author-facing: a plugin flag named like a c8ctl global can never be
		// delivered to the plugin. Reported here once, on demand, instead of on
		// every invocation of the plugin command.
		if (flagCollisions.length > 0) {
			say("");
			say(
				`Plugin flags that collide with c8ctl global flags (${flagCollisions.length}):`,
			);
			logger.table(
				flagCollisions.map((c) => ({
					Plugin: c.plugin,
					Command: c.command,
					Flag:
						c.kind === "short" ? `--${c.flag} (-${c.short})` : `--${c.flag}`,
					Effect:
						c.kind === "short"
							? `-${c.short} is a c8ctl alias and is ignored; --${c.flag} still works`
							: "reserved by c8ctl; never passed to the plugin (read it from ctx)",
				})),
			);
			say(
				"To resolve, in the plugin: rename a reserved flag; change or drop a reserved short alias. A required flag with a reserved name makes the command unusable.",
			);
		}

		if (collisions.length === 0) {
			say("");
			say(
				flagCollisions.length > 0
					? "No plugin name or command collisions detected."
					: "No plugin collisions detected.",
			);
			return;
		}

		say("");
		say(`Detected collisions (${collisions.length}):`);
		logger.table(
			collisions.map((c) => ({
				Kind: c.kind,
				Winner: c.winner,
				Loser: c.loser,
				Command: c.command ?? "—",
			})),
		);
		say("");
		say(
			"Resolution policy: first-registration-wins. The losing plugin's command (or the entire losing plugin, for plugin-name collisions) was dropped at load time.",
		);
		say(
			"To resolve: uninstall one of the colliding plugins, or ask the plugin author to rename. See docs/plugin-collisions.md for the full policy.",
		);
	},
);
