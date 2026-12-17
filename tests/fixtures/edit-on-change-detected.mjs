// Test preload: the first time the watcher writes a "Change detected" line
// to stdout, synchronously overwrite the file C8CTL_TEST_EDIT_ON_DETECT
// names with C8CTL_TEST_EDIT_CONTENT, before the line is even written.
// This replays, deterministically, a save made in reaction to the line:
// it lands after the line is produced and before the deploy runs, so it
// must not be recorded as part of that attempt.
import fs from "node:fs";

const target = process.env.C8CTL_TEST_EDIT_ON_DETECT;
const content = process.env.C8CTL_TEST_EDIT_CONTENT ?? "";
let done = false;
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
	if (!done && target !== undefined && String(chunk).includes("Change detected")) {
		done = true;
		fs.writeFileSync(target, content);
	}
	return realWrite(chunk, ...rest);
};
