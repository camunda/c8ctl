/**
 * A file that receives a one-time secret a response carries
 * (`--secret-file`). It is created before the request is sent, exclusively
 * and with mode 0600, so a request is never sent whose secret could not be
 * saved; the secret is written after the response.
 *
 * On Windows the mode does not apply: the file's permissions come from its
 * directory.
 */

import { closeSync, constants, openSync, unlinkSync, writeSync } from "node:fs";

/** An open, empty secret file. */
export interface SecretFile {
	readonly path: string;
	readonly fd: number;
}

/**
 * Create `path` for a secret: it must not exist (an existing file or a
 * symlink, even a dangling one, is refused, never followed or overwritten).
 *
 * @throws the `fs` error when the file exists or cannot be created.
 */
export function createSecretFile(path: string): SecretFile {
	const flags =
		constants.O_CREAT |
		constants.O_EXCL |
		constants.O_WRONLY |
		(constants.O_NOFOLLOW ?? 0);
	return { path, fd: openSync(path, flags, 0o600) };
}

/**
 * Write `secret` to the file and close it.
 *
 * @throws the `fs` error when the write fails (the file is closed).
 */
export function writeSecretFile(
	file: SecretFile,
	secret: string,
	write: typeof writeSync = writeSync,
): void {
	try {
		const bytes = Buffer.from(secret, "utf8");
		let offset = 0;
		while (offset < bytes.length) {
			offset += write(file.fd, bytes, offset, bytes.length - offset);
		}
	} finally {
		closeQuietly(file);
	}
}

/** Close and remove the (still empty) file, e.g. after a failed request. */
export function discardSecretFile(file: SecretFile): void {
	closeQuietly(file);
	try {
		unlinkSync(file.path);
	} catch {
		// Already gone: nothing to clean up.
	}
}

function closeQuietly(file: SecretFile): void {
	try {
		closeSync(file.fd);
	} catch {
		// Already closed.
	}
}
