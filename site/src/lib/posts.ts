import { getCollection } from "astro:content";

/** All posts, newest first. */
export async function getPosts() {
	const posts = await getCollection("blog");
	return posts.sort((a, b) => b.data.date.valueOf() - a.data.date.valueOf());
}

export const formatDate = (d: Date) =>
	d.toLocaleDateString("en-US", {
		year: "numeric",
		month: "long",
		day: "numeric",
		timeZone: "UTC",
	});
