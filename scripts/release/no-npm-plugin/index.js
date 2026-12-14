// Stands in for @semantic-release/npm; see package.json. semantic-release loads
// it only when .releaserc.json lists no plugins, which would be a mistake here.
throw new Error(
	"@semantic-release/npm is replaced by a stub in c8ctl: publishing goes through scripts/release/npm-publish.mjs (see RELEASE.md)",
);
