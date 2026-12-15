import { lstatSync, realpathSync } from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { gt, parse, rcompare } from "semver";

export const MODELER_RELEASE_URL =
	"https://downloads.camunda.cloud/release/camunda-modeler/";

export function latestStableModelerVersion(indexHtml: string): string {
	const versions = Array.from(
		indexHtml.matchAll(/href=["']([^/"']+)\/["']/g),
		(match) => match[1],
	).filter((version): version is string => version !== undefined);
	const latest = versions
		.filter((version) => {
			const parsed = parse(version);
			return parsed !== null && parsed.prerelease.length === 0;
		})
		.sort(rcompare)[0];

	if (!latest) {
		throw new Error(
			`No stable Camunda Modeler release found. Download manually from ${MODELER_RELEASE_URL}`,
		);
	}

	return latest;
}

export function isNewerModelerVersion(
	candidate: string,
	current: string,
): boolean {
	const candidateVersion = parse(candidate);
	const currentVersion = parse(current);
	if (!candidateVersion || !currentVersion) {
		throw new Error(
			`Invalid Camunda Modeler version "${candidate}" or "${current}"`,
		);
	}

	return gt(candidateVersion, currentVersion);
}

export function modelerMacArchiveName(
	version: string,
	architecture: string,
): string {
	if (architecture !== "arm64" && architecture !== "x64") {
		throw new Error(
			`Unsupported macOS architecture "${architecture}". Download Camunda Modeler manually from ${MODELER_RELEASE_URL}`,
		);
	}

	return `camunda-modeler-${version}-mac-${architecture}.zip`;
}

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const MAX_BAR_WIDTH = 40;
const MIN_BAR_WIDTH = 10;
// Room for the widest text, e.g. "100%  148.4/148.4 MB  999.9 MB/s  eta 999:59",
// so the bar keeps its width while the numbers change.
const INFO_WIDTH = 44;
// A rate measured over a shorter time is noise (e.g. "eta 1189:46").
const MIN_RATE_SAMPLE_MS = 1_000;

function megabytes(bytes: number): string {
	return (bytes / 1_048_576).toFixed(1);
}

/**
 * Render one download progress frame that stays shorter than the terminal
 * width, so redrawing it with a carriage return never wraps onto new lines.
 */
export function renderDownloadProgress({
	received,
	transferred = received,
	total,
	elapsedMs,
	columns,
	color,
}: {
	received: number;
	/** Bytes received by this invocation; the rate and ETA basis. */
	transferred?: number;
	total: number;
	elapsedMs: number;
	columns: number;
	color: boolean;
}): string {
	const rate =
		elapsedMs >= MIN_RATE_SAMPLE_MS ? (transferred * 1000) / elapsedMs : 0;
	const speed =
		elapsedMs >= MIN_RATE_SAMPLE_MS ? [`${megabytes(rate)} MB/s`] : [];
	if (total <= 0) {
		const spinner = SPINNER[Math.floor(elapsedMs / 100) % SPINNER.length];
		return [`${spinner} ${megabytes(received)} MB`, ...speed]
			.join("  ")
			.slice(0, columns - 1);
	}

	const fraction = Math.min(1, received / total);
	const etaSeconds =
		fraction < 1 && rate > 0 ? Math.ceil((total - received) / rate) : undefined;
	const info = [
		`${Math.floor(fraction * 100)}%`.padStart(4),
		`${megabytes(received)}/${megabytes(total)} MB`,
		...speed,
		...(etaSeconds === undefined
			? []
			: [
					`eta ${Math.floor(etaSeconds / 60)}:${String(etaSeconds % 60).padStart(2, "0")}`,
				]),
	].join("  ");

	const width = Math.min(MAX_BAR_WIDTH, columns - INFO_WIDTH - 2);
	if (width < MIN_BAR_WIDTH) return info.slice(0, columns - 1);

	const filled = Math.floor(fraction * width);
	const bar = color
		? `\u001b[36m${"━".repeat(filled)}\u001b[90m${"━".repeat(width - filled)}\u001b[0m`
		: `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
	return `${bar} ${info.slice(0, columns - width - 2)}`;
}

const MODELER_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const MODELER_ARCHIVE_NAME_PATTERN =
	/^camunda-modeler-\d{1,4}\.\d{1,4}\.\d{1,4}-(?:linux-x64\.tar\.gz|mac-(?:arm64|x64)\.zip|win-x64\.zip)$/;
const MODELER_LINUX_RELEASE_PATTERN =
	/^camunda-modeler-\d{1,4}\.\d{1,4}\.\d{1,4}-linux-x64$/;

/** A stable Modeler version (`major.minor.patch`), safe to build paths from. */
export function assertModelerVersion(version: string): string {
	if (!MODELER_VERSION_PATTERN.test(version)) {
		throw new Error(`Invalid Camunda Modeler version "${version}"`);
	}
	return version;
}

/** The directory a Linux release archive extracts to, e.g. `camunda-modeler-5.52.0-linux-x64`. */
export function modelerLinuxReleaseName(version: string): string {
	return `camunda-modeler-${assertModelerVersion(version)}-linux-x64`;
}

export function modelerLinuxArchiveName(version: string): string {
	return assertModelerArchiveName(`${modelerLinuxReleaseName(version)}.tar.gz`);
}

export function assertModelerLinuxReleaseName(name: string): string {
	if (!MODELER_LINUX_RELEASE_PATTERN.test(name)) {
		throw new Error(`Invalid Camunda Modeler release name "${name}"`);
	}
	return name;
}

export function assertModelerArchiveName(name: string): string {
	if (!MODELER_ARCHIVE_NAME_PATTERN.test(name)) {
		throw new Error(`Invalid Camunda Modeler archive name "${name}"`);
	}
	return name;
}

/** Real path of `path`, resolving symlinks in every existing ancestor. */
function realpathOfExistingPrefix(path: string): string {
	const missing: string[] = [];
	let current = path;
	for (;;) {
		try {
			return join(realpathSync(current), ...missing.reverse());
		} catch {
			const parent = dirname(current);
			if (parent === current) return join(current, ...missing.reverse());
			missing.push(basename(current));
			current = parent;
		}
	}
}

/**
 * Validate a path that is passed to a command run as root: it must be
 * absolute, free of `..` segments, newlines and NULs, must not start with
 * `-`, and must stay strictly inside `root` once symlinks in its parent
 * directories are resolved. The last segment is not followed, so a symlink
 * (like the launcher) can itself be validated and replaced.
 * Returns the resolved path.
 */
export function safePathInside(path: string, root: string): string {
	if (/[\0\r\n]/.test(path) || /[\0\r\n]/.test(root)) {
		throw new Error(`Refusing unsafe path ${JSON.stringify(path)}`);
	}
	if (path.startsWith("-") || !isAbsolute(path) || !isAbsolute(root)) {
		throw new Error(`Refusing path "${path}": it must be absolute`);
	}
	if (path.split(/[\\/]/).includes("..")) {
		throw new Error(`Refusing path "${path}": it must not contain ".."`);
	}
	const name = basename(path);
	if (name.startsWith("-")) {
		throw new Error(`Refusing path "${path}": its name starts with "-"`);
	}
	const realRoot = realpathOfExistingPrefix(resolve(root));
	const resolved = join(realpathOfExistingPrefix(dirname(resolve(path))), name);
	const inside = relative(realRoot, resolved);
	if (
		inside === "" ||
		inside === ".." ||
		inside.startsWith(`..${sep}`) ||
		isAbsolute(inside)
	) {
		throw new Error(`Refusing path "${path}": it is outside ${root}`);
	}
	return resolved;
}

/** Like {@link safePathInside}, and the path must be a regular file, not a symlink. */
export function safeRegularFileInside(path: string, root: string): string {
	const resolved = safePathInside(path, root);
	let isRegularFile = false;
	try {
		const stats = lstatSync(resolved);
		isRegularFile = stats.isFile() && !stats.isSymbolicLink();
	} catch {
		throw new Error(`Refusing path "${path}": it does not exist`);
	}
	if (!isRegularFile) {
		throw new Error(`Refusing path "${path}": it is not a regular file`);
	}
	return resolved;
}

/**
 * A regular file inside `dir`, where both `dir` and the file's resolved
 * location must stay inside `root`: a directory that is a symlink out of
 * `root` is refused, so nothing outside it is run or chmod-ed as root.
 */
export function safeReleaseFileInside({
	path,
	dir,
	root,
}: {
	path: string;
	dir: string;
	root: string;
}): string {
	const file = safeRegularFileInside(path, safePathInside(dir, root));
	return safePathInside(file, root);
}
