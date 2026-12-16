// Test preload: freezes Date.now() and advances it only when the test
// writes a new offset (in ms) to the file named by C8CTL_TEST_CLOCK_FILE.
// The watcher's deploy cooldown and racy window then expire exactly when
// the test says so, never on their own. Timers (setTimeout) keep real
// time, so debouncing still runs.
import { readFileSync } from "node:fs";

const file = process.env.C8CTL_TEST_CLOCK_FILE;
const origin = Date.now();
Date.now = () => {
	let offset = 0;
	try {
		offset = Number(readFileSync(file, "utf8")) || 0;
	} catch {}
	return origin + offset;
};
