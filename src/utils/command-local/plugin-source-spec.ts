/**
 * Canonical form of a plugin source, so `load plugin --from <url>` can find
 * the store manifest entry npm wrote for it. npm rewrites hosted git sources:
 * `https://github.com/o/repo`, `git+https://github.com/o/repo.git` and
 * `git@github.com:o/repo.git` are all recorded as `github:o/repo`.
 */

const HOSTS: Record<string, string> = {
	"github.com": "github",
	"gitlab.com": "gitlab",
	"bitbucket.org": "bitbucket",
};

/**
 * Normalize a non-file plugin source spec for comparison. Hosted git sources
 * (URL, scp-like or shortcut form; with or without `git+`, `.git` and a
 * trailing `/`) become `<host>:<owner>/<repo>[#ref]`; other specs only lose
 * the `git+` prefix and trailing slashes.
 */
export function normalizePluginSourceSpec(spec: string): string {
	let s = spec.trim();
	let ref = "";
	const hash = s.indexOf("#");
	if (hash !== -1) {
		ref = s.slice(hash);
		s = s.slice(0, hash);
	}
	s = s.replace(/^git\+/i, "").replace(/\/+$/, "");

	const shortcut =
		/^(github|gitlab|bitbucket):([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(s);
	if (shortcut) {
		return `${shortcut[1].toLowerCase()}:${shortcut[2]}/${shortcut[3]}${ref}`;
	}

	const scp =
		/^(?:[^@/:]+@)?([^:/]+\.[^:/]+):([^/]+)\/([^/]+?)(?:\.git)?$/.exec(s);
	if (scp) {
		const host = HOSTS[scp[1].toLowerCase()];
		if (host) return `${host}:${scp[2]}/${scp[3]}${ref}`;
	}

	try {
		const u = new URL(s);
		const host = HOSTS[u.hostname.toLowerCase()];
		if (host && /^(https?|git|ssh):$/i.test(u.protocol)) {
			const m = /^\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(u.pathname);
			if (m) return `${host}:${m[1]}/${m[2]}${ref}`;
		}
	} catch {
		// not a URL: compare as text
	}
	return `${s}${ref}`;
}
