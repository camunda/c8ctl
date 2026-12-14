import { type BuildOptions, type BuildResult, build } from "esbuild";

export async function buildWithNoWarnings(
	options: BuildOptions,
	buildName: string,
): Promise<BuildResult> {
	const result = await build(options);
	if (result.warnings.length > 0) {
		throw new Error(
			`${buildName} emitted ${result.warnings.length} esbuild warning(s)`,
		);
	}
	return result;
}
