import { resolve } from "node:path";
import type { Message } from "esbuild";
import { type BuildOptions, type BuildResult, build } from "esbuild";

export function isTypedEnvSideEffectsWarning({
	warning,
	packageJsonPath,
	workingDirectory,
}: {
	warning: Message;
	packageJsonPath: string;
	workingDirectory: string;
}): boolean {
	return (
		warning.text ===
			'The value for "sideEffects" must be a boolean or an array' &&
		warning.location?.file !== undefined &&
		resolve(workingDirectory, warning.location.file) ===
			resolve(packageJsonPath)
	);
}

export async function buildWithNoWarnings(
	options: BuildOptions,
	buildName: string,
	isAllowedWarning: (warning: Message) => boolean = () => false,
): Promise<BuildResult> {
	// logOverride can discard diagnostics before the warning policy sees them.
	const result = await build({ ...options, logOverride: {} });
	const unexpectedWarnings = result.warnings.filter(
		(warning) => !isAllowedWarning(warning),
	);
	if (unexpectedWarnings.length > 0) {
		throw new Error(
			`${buildName} emitted ${unexpectedWarnings.length} esbuild warning(s)`,
		);
	}
	return result;
}
