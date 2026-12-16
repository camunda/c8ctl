import { defineConfig } from "astro/config";
import camundaDark from "./src/styles/shiki-camunda-dark.mjs";

// Host-agnostic: override SITE_URL / SITE_BASE to deploy elsewhere.
const siteUrl = new URL(process.env.SITE_URL ?? "https://camunda.github.io/c8ctl");
const base = process.env.SITE_BASE ?? "/c8ctl/";

export default defineConfig({
	site: siteUrl.origin,
	base,
	trailingSlash: "always",
	markdown: {
		shikiConfig: { theme: camundaDark },
	},
});
