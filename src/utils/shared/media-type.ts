// Media-type predicates shared by the API catalogue and the request builder.

/** The base of a media type, lowercased: `Multipart/Form-Data; x=1` → `multipart/form-data`. */
function mediaBase(type: string): string {
	return (type.split(";")[0] ?? "").trim().toLowerCase();
}

/**
 * Whether an operation's body is sent as multipart: it takes a multipart
 * type (in any case) and no type a JSON body matches (`application/json`,
 * `+json`, or a range such as `application/*` or `*\/*`).
 */
export function isMultipartBody(types: readonly string[]): boolean {
	const bases = types.map(mediaBase);
	const json = bases.some(
		(t) =>
			t === "application/json" ||
			t.endsWith("+json") ||
			t === "application/*" ||
			t === "*/*",
	);
	return !json && bases.some((t) => t.startsWith("multipart/"));
}
