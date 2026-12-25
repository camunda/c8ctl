// PROTOTYPE, not wired into c8ctl. Pure functions only: no I/O, so the
// flag-to-profile contract can be reviewed and tested on its own.

/** Compose profiles of docker-compose-profiles.yaml (camunda-distributions). */
export const PROFILES = Object.freeze(['light', 'full', 'hub-only']);

/**
 * Values accepted by --with. The Orchestration Cluster and Connectors are one
 * unit that is always started, so `cluster`/`connectors` are accepted but
 * change nothing. `hub-only` is the standalone Hub (no cluster).
 */
export const WITH_VALUES = Object.freeze(['cluster', 'connectors', 'hub', 'optimize', 'hub-only']);

/**
 * Map --with values (repeatable, comma-separated) to one Compose profile.
 * Returns { profile, notes } or throws an Error with a user-facing message.
 *
 *   (nothing)                     -> light
 *   hub | optimize | hub,optimize -> full  (the released artifact bundles Hub and Optimize in full)
 *   hub-only                      -> hub-only (cannot be combined)
 */
export function resolveProfile(withFlags = []) {
	const requested = new Set(
		[withFlags]
			.flat()
			.flatMap((v) => String(v).split(','))
			.map((v) => v.trim().toLowerCase())
			.filter(Boolean),
	);
	const unknown = [...requested].filter((v) => !WITH_VALUES.includes(v));
	if (unknown.length > 0) {
		throw new Error(`Unknown --with value: ${unknown.join(', ')}. Use: ${WITH_VALUES.join(', ')}`);
	}
	const notes = [];
	if (requested.has('hub-only')) {
		const others = [...requested].filter((v) => v !== 'hub-only' && v !== 'hub');
		if (others.length > 0) {
			throw new Error(`--with hub-only starts Hub without a cluster and cannot be combined with: ${others.join(', ')}`);
		}
		return { profile: 'hub-only', notes };
	}
	const hub = requested.has('hub');
	const optimize = requested.has('optimize');
	if (hub || optimize) {
		if (hub !== optimize) {
			notes.push(
				`The released Compose file has no profile with only ${hub ? 'Hub' : 'Optimize'}; starting "full" (Hub and Optimize).`,
			);
		}
		return { profile: 'full', notes };
	}
	return { profile: 'light', notes };
}

/** Release download URL for a Camunda minor (rolling release, one zip per minor). */
export function releaseUrl(template, version) {
	if (!/^\d+\.\d+$/.test(version)) {
		throw new Error(`Version must be a Camunda minor such as 8.10 (got "${version}"); the Compose release is per minor.`);
	}
	return template.replaceAll('{version}', version);
}

/**
 * Arguments for `docker` that run one Compose verb against the released file.
 * status -> `compose ps`, stop -> `compose stop` (keeps data), stop --purge -> `compose down -v`.
 */
export function composeArgs({ dir, composeFile, project, profile }, verb, { purge = false } = {}) {
	if (!PROFILES.includes(profile)) {
		throw new Error(`Unknown profile ${profile}`);
	}
	const base = ['compose', '--project-directory', dir, '-f', `${dir}/${composeFile}`, '-p', project, '--profile', profile];
	switch (verb) {
		case 'start':
			return [...base, 'up', '-d', '--wait'];
		case 'status':
			return [...base, 'ps', '--format', 'json'];
		case 'stop':
			return purge ? [...base, 'down', '-v'] : [...base, 'stop'];
		default:
			throw new Error(`Unknown verb ${verb}`);
	}
}
