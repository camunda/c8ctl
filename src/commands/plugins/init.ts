/**
 * `init plugin` command
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { c8ctl, handleCommandError } from "../../core/index.ts";
import { defineCommand } from "../../framework/index.ts";
import { scaffoldC8ctlRange } from "../../utils/index.ts";
import { getTemplate, renderTemplate } from "../helpers/plugin-helpers.ts";

/**
 * Initialize a new plugin project from the TypeScript or JavaScript template
 */
export const initPluginCommand = defineCommand(
	"init",
	"plugin",
	async (ctx, flags, args) => {
		const { logger } = ctx;
		const { mkdirSync, writeFileSync } = await import("node:fs");

		const rawName = args.name || "myplugin";
		// Convention over configuration: plugin name is the suffix after 'c8ctl-plugin-'
		const pluginName = rawName.startsWith("c8ctl-plugin-")
			? rawName.slice("c8ctl-plugin-".length)
			: rawName;

		if (!pluginName) {
			logger.info("Example: c8ctl init plugin myplugin", {
				essential: true,
				stream: "stderr",
			});
			throw new Error(
				'Plugin name cannot be empty. Provide a name suffix after "c8ctl-plugin-".',
			);
		}

		const dirName = `c8ctl-plugin-${pluginName}`;

		// The scaffold's package.json uses `pluginName` as its npm package name.
		// Its generated directory name is longer, but remains below filesystem
		// component limits because this suffix is ASCII and capped at 214 chars.
		const { builtinModules } = await import("node:module");
		const reservedNames = new Set(["node_modules", "favicon.ico"]);
		const invalidPackageName =
			!/^[a-z0-9][a-z0-9._-]*$/.test(pluginName) ||
			pluginName.length > 214 ||
			reservedNames.has(pluginName) ||
			builtinModules.includes(pluginName);
		if (invalidPackageName) {
			logger.info("Example: c8ctl init plugin my-plugin", {
				essential: true,
				stream: "stderr",
			});
			throw new Error(
				`Invalid plugin name "${rawName}": "${pluginName}" is not a valid npm package name. Use only lowercase letters, digits, "-", "." and "_", start with a letter or digit, and avoid reserved names such as "node_modules" or Node.js built-in module names.`,
			);
		}

		const pluginDir = resolve(process.cwd(), dirName);

		// Check if directory already exists
		if (existsSync(pluginDir)) {
			logger.info("Choose a different name or remove the existing directory", {
				essential: true,
			});
			throw new Error(`Directory "${dirName}" already exists.`);
		}

		try {
			logger.info(`Creating plugin: ${dirName}...`);

			const templateVars = {
				PLUGIN_NAME: pluginName,
				PLUGIN_DIR: dirName,
				// Pin the scaffold to the c8ctl creating it (#1587): it type-checks
				// against this c8ctl's SDK types and declares it runs on it.
				C8CTL_RANGE: scaffoldC8ctlRange(c8ctl.version),
			};
			const js = flags.js === true;
			const tpl = (name: string) => (js ? `js/${name}` : name);

			// Create plugin directory
			mkdirSync(pluginDir, { recursive: true });

			// Create package.json
			writeFileSync(
				join(pluginDir, "package.json"),
				renderTemplate(tpl("package.json"), templateVars),
			);

			// Create tsconfig.json
			writeFileSync(
				join(pluginDir, "tsconfig.json"),
				getTemplate(tpl("tsconfig.json.template")),
			);

			if (js) {
				// The JavaScript source is the root entry point itself
				writeFileSync(
					join(pluginDir, "c8ctl-plugin.js"),
					renderTemplate("js/c8ctl-plugin.js", templateVars),
				);
			} else {
				// Create src directory
				mkdirSync(join(pluginDir, "src"), { recursive: true });

				// Create root c8ctl-plugin.js entry point
				writeFileSync(
					join(pluginDir, "c8ctl-plugin.js"),
					getTemplate("c8ctl-plugin.js"),
				);

				// Create c8ctl-plugin.ts
				writeFileSync(
					join(pluginDir, "src", "c8ctl-plugin.ts"),
					renderTemplate("c8ctl-plugin.ts", templateVars),
				);
			}

			// Create README.md
			const readme = renderTemplate(tpl("README.md"), templateVars);

			writeFileSync(join(pluginDir, "README.md"), readme);

			// Create AGENTS.md
			const agents = getTemplate("AGENTS.md");

			writeFileSync(join(pluginDir, "AGENTS.md"), agents);

			// Create .gitignore (stored as 'gitignore' to survive npm publish)
			writeFileSync(join(pluginDir, ".gitignore"), getTemplate("gitignore"));

			logger.success("Plugin scaffolding created successfully!");
			const nextSteps = renderTemplate(
				tpl("init-plugin-next-steps.txt"),
				templateVars,
			);
			for (const line of nextSteps.split("\n")) {
				logger.info(line);
			}
		} catch (error) {
			handleCommandError(logger, "Failed to create plugin", error);
		}
	},
);
