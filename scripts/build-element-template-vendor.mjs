import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWithNoWarnings } from "./esbuild-build.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

await buildWithNoWarnings(
	{
		absWorkingDir: root,
		entryPoints: ["default-plugins/element-template/vendor-src/bundle-entry.js"],
		bundle: true,
		format: "cjs",
		platform: "node",
		outfile: "dist/vendor/bpmn-element-templates.cjs",
		logLevel: "info",
	},
	"build:vendor:element-template",
);
