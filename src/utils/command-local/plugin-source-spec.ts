/**
 * Canonical form of a plugin source, so `load plugin --from <url>` can find
 * the store manifest entry npm wrote for it. npm rewrites hosted git sources:
 * `https://github.com/o/repo`, `git+https://github.com/o/repo.git` and
 * `git@github.com:o/repo.git` are all recorded as `github:o/repo`.
 */

const HOSTS: ReadonlyMap<string, string> = new Map([
	["github.com", "github"],
	["gitlab.com", "gitlab"],
	["bitbucket.org", "bitbucket"],
]);

/**
 * `<host>:<namespace>/<repo>[#ref]`, or null when the namespace has more
 * segments than the host allows: only GitLab has nested groups
 * (`gitlab:group/subgroup/repo`); GitHub and Bitbucket take one owner.
 */
function canonical(
	host: string,
	namespaceWithSlash: string,
	repo: string,
	ref: string,
): string | null {
	const namespace = namespaceWithSlash.slice(0, -1);
	// GitLab routes (`/-/jobs/artifacts/...`, `/-/archive/...`) are not repos.
	if (namespace.split("/").includes("-")) return null;
	if (host !== "gitlab" && namespace.includes("/")) return null;
	return `${host}:${namespace}/${repo}${ref}`;
}

/**
 * Credentials that make a hosted repo source differ from the plain repo:
 * empty for no user or the hosts' own `git` user without a password.
 */
function credentialPrefix(user: string, password: string): string {
	if (password) return `${user}:${password}@`;
	return user === "" || user === "git" ? "" : `${user}@`;
}

/**
 * Normalize a non-file plugin source spec for comparison. Hosted git sources
 * (URL, scp-like or shortcut form; with or without `git+`, `.git` and a
 * trailing `/`) become `<host>:<owner>/<repo>[#ref]`. Other specs only lose
 * the `git+` prefix; a URL also gets a lowercase scheme and host. Path and
 * query are kept verbatim: any difference may select a different plugin.
 */
export function normalizePluginSourceSpec(spec: string): string {
	let s = spec.trim();
	let ref = "";
	const hash = s.indexOf("#");
	if (hash !== -1) {
		ref = s.slice(hash);
		s = s.slice(0, hash);
	}
	const raw = s.replace(/^git\+/i, "");
	s = raw.replace(/\/+$/, "");
	// npm reads bare `owner/repo` as GitHub shorthand and saves it as
	// `github:owner/repo`: key both forms alike.
	if (/^[A-Za-z0-9_][^:/\s@]*\/[^/\s]+$/.test(s)) s = `github:${s}`;

	const shortcut =
		/^(github|gitlab|bitbucket):((?:[^/]+\/)+)([^/]+?)(?:\.git)?$/i.exec(s);
	if (shortcut) {
		const host = shortcut[1].toLowerCase();
		const hosted = canonical(host, shortcut[2], shortcut[3], ref);
		if (hosted) return hosted;
	}

	const scp =
		/^(?:([^@/:]+)@)?([^:/]+\.[^:/]+):((?:[^/]+\/)+)([^/]+?)(?:\.git)?$/.exec(
			s,
		);
	// The SSH user is significant: only the hosts' own `git` user (or none)
	// is the plain repo npm records as `<host>:<owner>/<repo>`. Another user
	// keeps its name in the key, ahead of the still-normalized repo.
	if (scp) {
		const host = HOSTS.get(scp[2].toLowerCase());
		const hosted = host && canonical(host, scp[3], scp[4], ref);
		if (hosted) return credentialPrefix(scp[1] ?? "", "") + hosted;
	}

	try {
		const u = new URL(s);
		const host = HOSTS.get(u.hostname.toLowerCase());
		// A query string selects content (e.g. `?job=` on GitLab artifact
		// downloads), so such a URL is never a plain repo reference. Check the
		// raw text: `URL` reports an empty or `?/` query as no query.
		// Credentials are significant too: a user other than the hosts' `git`
		// user, or a password, stays in the key ahead of the normalized repo.
		if (host && !raw.includes("?") && /^(https?|git|ssh):$/i.test(u.protocol)) {
			const m = /^\/((?:[^/]+\/)+)([^/]+?)(?:\.git)?$/.exec(u.pathname);
			const hosted = m && canonical(host, m[1], m[2], ref);
			if (hosted) return credentialPrefix(u.username, u.password) + hosted;
		}
		const parts = /^([a-z][a-z0-9+.-]*:\/\/)([^/?\\]*)(.*)$/i.exec(raw);
		if (parts) {
			// Lowercase scheme and host (not userinfo); the authority ends at
			// `/`, `?` or `\` (Node's URL parser treats `\` as a path separator
			// for http(s)). Path, query and ref are kept verbatim.
			const at = parts[2].lastIndexOf("@");
			const authority =
				parts[2].slice(0, at + 1) + parts[2].slice(at + 1).toLowerCase();
			// A bare `/` path is the same request as no path (http/https).
			const rest =
				parts[3] === "/" && /^https?:\/\/$/i.test(parts[1]) ? "" : parts[3];
			return `${parts[1].toLowerCase()}${authority}${rest}${ref}`;
		}
	} catch {
		// not a URL: compare as text
	}
	return `${raw}${ref}`;
}
