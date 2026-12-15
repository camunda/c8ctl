/**
 * Read the package name from an npm package tarball (`.tgz`/`.tar.gz`/`.tar`).
 *
 * An npm tarball holds its files under one top-level directory (`package/` by
 * convention, but npm accepts any), so the manifest is the `package.json`
 * directly below the first path segment. Returns `null` for anything that is
 * not a readable tarball with a named manifest — callers fall back to other
 * ways of naming the package, never to guessing.
 */

import { readFileSync, statSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const BLOCK = 512;

function readString(buf: Buffer, offset: number, length: number): string {
	const slice = buf.subarray(offset, offset + length);
	const nul = slice.indexOf(0);
	return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf-8");
}

function readOctal(buf: Buffer, offset: number, length: number): number {
	const text = readString(buf, offset, length).trim();
	return text === "" ? 0 : Number.parseInt(text, 8);
}

/** Parse a PAX extended header body and return its `path`, if any. */
function paxPath(body: Buffer): string | undefined {
	let pos = 0;
	let path: string | undefined;
	while (pos < body.length) {
		const space = body.indexOf(0x20, pos);
		if (space === -1) break;
		const len = Number.parseInt(body.subarray(pos, space).toString(), 10);
		if (!Number.isFinite(len) || len <= 0) break;
		const record = body.subarray(space + 1, pos + len - 1).toString("utf-8");
		const eq = record.indexOf("=");
		if (eq !== -1 && record.slice(0, eq) === "path") {
			path = record.slice(eq + 1);
		}
		pos += len;
	}
	return path;
}

function isManifestPath(path: string): boolean {
	const parts = path.replace(/^\.\//, "").split("/");
	return parts.length === 2 && parts[1] === "package.json";
}

/** Extract the package.json text from tar bytes, or null (also when there are several). */
export function readManifestFromTar(tar: Buffer): string | null {
	// A tarball with several manifests is ambiguous: which one npm leaves on
	// disk depends on extraction order, so report none rather than guess.
	let manifest: string | null = null;
	let offset = 0;
	let pendingPath: string | undefined;
	while (offset + BLOCK <= tar.length) {
		const header = tar.subarray(offset, offset + BLOCK);
		if (header.every((b) => b === 0)) return manifest;
		const size = readOctal(header, 124, 12);
		// A malformed size (non-numeric, negative, or past the end of the
		// archive) would stall or overrun the cursor: treat it as unreadable.
		if (
			!Number.isSafeInteger(size) ||
			size < 0 ||
			offset + BLOCK + size > tar.length
		) {
			return null;
		}
		const type = String.fromCharCode(header[156] || 0x30);
		const prefix = readString(header, 345, 155);
		const name = readString(header, 0, 100);
		const bodyStart = offset + BLOCK;
		const body = tar.subarray(bodyStart, bodyStart + size);
		offset = bodyStart + Math.ceil(size / BLOCK) * BLOCK;

		if (type === "x") {
			pendingPath = paxPath(body) ?? pendingPath;
			continue;
		}
		if (type === "L") {
			pendingPath = readString(body, 0, body.length);
			continue;
		}
		if (type === "g") continue;

		const path = pendingPath ?? (prefix ? `${prefix}/${name}` : name);
		pendingPath = undefined;
		if ((type === "0" || type === "\0") && isManifestPath(path)) {
			if (manifest !== null) return null;
			manifest = body.toString("utf-8");
		}
	}
	return manifest;
}

/**
 * The `name` in a local tarball's package.json, or null when `filePath` is not
 * a readable package tarball.
 */
export function getPackageNameFromTarball(filePath: string): string | null {
	try {
		if (!statSync(filePath).isFile()) return null;
		let bytes = readFileSync(filePath);
		if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
			bytes = gunzipSync(bytes);
		}
		const manifest = readManifestFromTar(bytes);
		if (manifest === null) return null;
		const parsed: unknown = JSON.parse(manifest);
		if (typeof parsed !== "object" || parsed === null) return null;
		const name = "name" in parsed ? parsed.name : undefined;
		return typeof name === "string" && name.trim() !== "" ? name : null;
	} catch {
		return null;
	}
}
