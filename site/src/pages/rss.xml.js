import rss from "@astrojs/rss";
import { getPosts } from "../lib/posts";
import { absoluteUrl } from "../lib/url";

export async function GET(context) {
	const posts = await getPosts();
	return rss({
		title: "c8ctl blog",
		description: "News and release digests for c8ctl, the Camunda 8 CLI.",
		site: absoluteUrl(),
		items: posts.map((p) => ({
			title: p.data.title,
			pubDate: p.data.date,
			description: p.data.summary,
			link: absoluteUrl(`blog/${p.id}/`),
			categories: p.data.tags,
		})),
	});
}
