/**
 * A file that receives a one-time secret a response carries
 * (`--secret-file`). It is created before the request is sent, exclusively
 * and with mode 0600, so a request is never sent whose secret could not be
 * saved; the secret is written after the response.
 *
 * The file is identified by the device and inode it was created with: c8ctl
 * removes the path, or reports the secret as saved there, only while the
 * path still names that file. A path replaced while the request was pending
 * is never removed.
 *
 * On Windows the mode does not apply: the file's permissions come from its
 * directory.
 */

import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	unlinkSync,
	writeSync,
} from "node:fs";

/** An open, empty secret file. */
export interface SecretFile {
	readonly path: string;
	readonly fd: number;
	readonly dev: number;
	readonly ino: number;
	/** Whether `fd` was closed (it is closed exactly once). */
	closed: boolean;
}

/** The file operations a secret file uses (replaceable in tests). */
export interface SecretFileIo {
	write: typeof writeSync;
	fsync: typeof fsyncSync;
	close: typeof closeSync;
}

const NODE_IO: SecretFileIo = {
	write: writeSync,
	fsync: fsyncSync,
	close: closeSync,
};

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
	const fd = openSync(path, flags, 0o600);
	try {
		const { dev, ino } = fstatSync(fd);
		return { path, fd, dev, ino, closed: false };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/** Whether `file.path` still names the file c8ctl created. */
export function ownsSecretPath(file: SecretFile): boolean {
	try {
		const stat = lstatSync(file.path);
		return stat.dev === file.dev && stat.ino === file.ino;
	} catch {
		return false;
	}
}

/**
 * Write `secret` to the file, flush it to storage and close it. Every
 * failure, the flush and the close included, is thrown: a secret is only
 * reported as saved when it reached the file. The path must still name the
 * file c8ctl created.
 *
 * @throws the `fs` error when a write, the flush or the close fails, or an
 * error when the path no longer names the created file.
 */
export function writeSecretFile(
	file: SecretFile,
	secret: string,
	io: Partial<SecretFileIo> = {},
): void {
	const { write, fsync, close } = { ...NODE_IO, ...io };
	try {
		const bytes = Buffer.from(secret, "utf8");
		let offset = 0;
		while (offset < bytes.length) {
			offset += write(file.fd, bytes, offset, bytes.length - offset);
		}
		fsync(file.fd);
	} finally {
		if (!file.closed) {
			file.closed = true;
			close(file.fd);
		}
	}
	if (!ownsSecretPath(file)) {
		throw new Error(
			`${file.path} was replaced or removed while c8ctl wrote it`,
		);
	}
}

/**
 * Close the file and remove it, e.g. after a failed request. The path is
 * removed only while it still names the file c8ctl created.
 */
export function discardSecretFile(file: SecretFile): void {
	if (!file.closed) {
		file.closed = true;
		try {
			closeSync(file.fd);
		} catch {
			// Nothing was written: a failed close loses nothing.
		}
	}
	if (!ownsSecretPath(file)) return;
	try {
		unlinkSync(file.path);
	} catch {
		// Already gone: nothing to clean up.
	}
}
