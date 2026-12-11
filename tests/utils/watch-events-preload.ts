/**
 * Preload that suppresses native events under one watched root and delivers
 * test-requested events to its registered watcher callbacks.
 */

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";

type WatchCallback = (
	eventType: string,
	filename: string | Buffer | null,
) => void;

interface ControlledEvent {
	sequence: number;
	watchPath: string;
	eventType: string;
	filename: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWatchCallback(value: unknown): value is WatchCallback {
	return typeof value === "function";
}

function controlledEventOf(value: unknown): ControlledEvent | undefined {
	if (
		!isRecord(value) ||
		typeof value.sequence !== "number" ||
		!Number.isSafeInteger(value.sequence) ||
		typeof value.watchPath !== "string" ||
		typeof value.eventType !== "string" ||
		(value.filename !== null && typeof value.filename !== "string")
	) {
		return undefined;
	}
	return {
		sequence: value.sequence,
		watchPath: value.watchPath,
		eventType: value.eventType,
		filename: value.filename,
	};
}

const controlFile = process.env.C8CTL_TEST_WATCH_EVENT_CONTROL;
const configuredRoot = process.env.C8CTL_TEST_WATCH_EVENT_ROOT;

if (controlFile && configuredRoot) {
	const root = fs.realpathSync(configuredRoot);
	const controlledWatches: { path: string; callback: WatchCallback }[] = [];
	const originalWatch = fs.watch;
	const controlledWatch = (...args: unknown[]): unknown => {
		const [path, options, possibleCallback] = args;
		if (typeof path !== "string") {
			return Reflect.apply(originalWatch, fs, args);
		}
		const callback = isWatchCallback(options) ? options : possibleCallback;
		if (!isWatchCallback(callback)) {
			return Reflect.apply(originalWatch, fs, args);
		}
		const watchPath = fs.realpathSync(path);
		const pathFromRoot = relative(root, watchPath);
		const isUnderRoot =
			pathFromRoot === "" ||
			(pathFromRoot !== ".." &&
				!pathFromRoot.startsWith(`..${sep}`) &&
				!isAbsolute(pathFromRoot));
		if (!isUnderRoot) {
			return Reflect.apply(originalWatch, fs, args);
		}

		const suppressNativeEvent: WatchCallback = () => undefined;
		const watcherArgs = isWatchCallback(options)
			? [path, suppressNativeEvent]
			: [path, options, suppressNativeEvent];
		const watcher = Reflect.apply(originalWatch, fs, watcherArgs);
		controlledWatches.push({ path: watchPath, callback });
		return watcher;
	};
	Object.defineProperty(fs, "watch", {
		value: controlledWatch,
		writable: true,
	});
	syncBuiltinESMExports();

	const originalSetInterval = globalThis.setInterval;
	const controlledSetInterval = (...args: unknown[]): unknown => {
		const adjustedArgs = [...args];
		if (adjustedArgs[1] === 250 || adjustedArgs[1] === 1000) {
			adjustedArgs[1] = 60_000;
		}
		return Reflect.apply(originalSetInterval, globalThis, adjustedArgs);
	};
	Object.assign(globalThis, { setInterval: controlledSetInterval });

	let lastSequence = 0;
	const dispatchRequestedEvent = (): void => {
		let rawRequest: unknown;
		try {
			rawRequest = JSON.parse(fs.readFileSync(controlFile, "utf8"));
		} catch {
			return;
		}
		const request = controlledEventOf(rawRequest);
		if (!request || request.sequence <= lastSequence) return;
		lastSequence = request.sequence;

		const targetPath = fs.realpathSync(request.watchPath);
		const matches = controlledWatches.filter(
			({ path }) => path === targetPath,
		);
		let delivered = false;
		if (matches.length === 1) {
			const [match] = matches;
			if (match) {
				match.callback(request.eventType, request.filename);
				delivered = true;
			}
		}
		fs.writeFileSync(
			`${controlFile}.ack`,
			JSON.stringify({
				sequence: request.sequence,
				delivered,
				watcherCount: matches.length,
			}),
		);
	};
	const eventPoller = originalSetInterval(dispatchRequestedEvent, 10);
	eventPoller.unref();
}
