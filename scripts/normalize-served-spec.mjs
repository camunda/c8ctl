// Normalise a served OpenAPI document for a stable, diffable fixture:
// sorted keys, volatile `servers` removed. Fails on an empty or non-OpenAPI
// document. Usage: node normalize-served-spec.mjs <in> <out>
import { readFileSync, writeFileSync } from "node:fs";

const [input, output] = process.argv.slice(2);
const text = readFileSync(input, "utf8");
if (text.trim() === "") throw new Error("The served document is empty.");
const doc = JSON.parse(text);
if (
	typeof doc.openapi !== "string" ||
	!doc.openapi.startsWith("3.") ||
	typeof doc.paths !== "object" ||
	Object.keys(doc.paths ?? {}).length === 0
) {
	throw new Error("The served document is not an OpenAPI 3 document with paths.");
}
delete doc.servers;
const sort = (value) =>
	Array.isArray(value)
		? value.map(sort)
		: value && typeof value === "object"
			? Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((k) => [k, sort(value[k])]),
				)
			: value;
writeFileSync(output, `${JSON.stringify(sort(doc), null, "\t")}\n`);
console.log(`${Object.keys(doc.paths).length} paths, OpenAPI ${doc.openapi}`);
