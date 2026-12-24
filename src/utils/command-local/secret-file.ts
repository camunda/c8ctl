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
	fchmodSync,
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
	readonly dev: bigint;
	readonly ino: bigint;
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
	// Windows has no O_NOFOLLOW, and an exclusive create there goes through
	// a dangling symlink or junction: refuse any existing entry first.
	refuseExisting(path);
	const fd = openSync(path, flags, 0o600);
	let file: SecretFile;
	let identity: { dev: bigint; ino: bigint } | undefined;
	try {
		const { dev, ino } = fstatSync(fd, { bigint: true });
		identity = { dev, ino };
		// The create mode is masked by the umask: set 0600 explicitly and
		// verify it, so the owner can always read the only copy.
		if (process.platform !== "win32") fchmodSync(fd, 0o600);
		const { mode } = fstatSync(fd, { bigint: true });
		if (process.platform !== "win32" && (mode & 0o777n) !== 0o600n) {
			throw Object.assign(
				new Error(
					`EPERM: ${path} could not be given mode 0600 (it has ${(mode & 0o777n).toString(8)})`,
				),
				{ code: "EPERM" },
			);
		}
		file = { path, fd, dev, ino, closed: false };
	} catch (error) {
		closeSync(fd);
		// Remove the empty file only when the path still names the file
		// c8ctl created: never delete an entry whose ownership is unknown.
		if (identity && ownsSecretPath({ path, fd, ...identity, closed: true })) {
			try {
				unlinkSync(path);
			} catch {
				// Removing the empty file is best effort; nothing was written.
			}
		}
		throw error;
	}
	if (!ownsSecretPath(file)) {
		file.closed = true;
		closeSync(fd);
		throw Object.assign(
			new Error(`EEXIST: ${path} was replaced while c8ctl created it`),
			{ code: "EEXIST" },
		);
	}
	return file;
}

function refuseExisting(path: string): void {
	if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return;
	throw Object.assign(
		new Error(`EEXIST: file already exists, open '${path}'`),
		{
			code: "EEXIST",
			path,
		},
	);
}

/**
 * Whether two stats name the same file. Compared as bigints: Windows file
 * ids exceed 2^53. A `dev` of 0 (some Windows file systems report no volume
 * serial) is compared by file id alone.
 */
function sameFile(
	a: { dev: bigint; ino: bigint },
	b: { dev: bigint; ino: bigint },
): boolean {
	if (a.ino !== b.ino) return false;
	return a.dev === b.dev || a.dev === 0n || b.dev === 0n;
}

/** Whether `file.path` still names the file c8ctl created. */
export function ownsSecretPath(file: SecretFile): boolean {
	try {
		const stat = lstatSync(file.path, { bigint: true });
		return !stat.isSymbolicLink() && stat.isFile() && sameFile(stat, file);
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
