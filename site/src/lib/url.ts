const base = import.meta.env.BASE_URL.replace(/\/+$/, "");

/** Base-aware site path, e.g. `url("blog/")` -> `/c8ctl/blog/`. */
export function url(path = ""): string {
	const p = path.replace(/^\/+/, "");
	return `${base}/${p}`;
}

/** Absolute URL for feeds and canonical links. */
export function absoluteUrl(path = ""): string {
	return new URL(url(path), import.meta.env.SITE).href;
}

export const links = {
	repo: "https://github.com/camunda/c8ctl",
	releases: "https://github.com/camunda/c8ctl/releases",
	npm: "https://www.npmjs.com/package/@camunda8/cli",
	docs: "https://docs.camunda.io/docs/next/apis-tools/c8ctl/getting-started/",
	pr: (n: number | string) => `https://github.com/camunda/c8ctl/pull/${n}`,
};
