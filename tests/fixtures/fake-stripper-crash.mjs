// Test preload: for the first C8CTL_TEST_FAKE_CRASHES starts (counted in the
// file C8CTL_TEST_FAKE_CRASH_COUNTER), exit as Node 22's type stripper does
// when it crashes before the CLI starts. Later starts echo stdin and exit 0,
// before the CLI runs. C8CTL_TEST_FAKE_CRASH_MARKER=0 drops the preload's
// "before the CLI started" line, as for a crash after the CLI started.
import { readFileSync, writeFileSync } from "node:fs";

const counter = process.env.C8CTL_TEST_FAKE_CRASH_COUNTER;
const crashes = Number(process.env.C8CTL_TEST_FAKE_CRASHES ?? "0");
let count = 0;
try {
	count = Number(readFileSync(counter, "utf8"));
} catch {
	/* first start */
}
writeFileSync(counter, String(count + 1));

if (count < crashes) {
	process.stderr.write(`Error [ERR_INTERNAL_ASSERTION]: memory access out of bounds
    at Function.fail (node:internal/assert:17:9)
    at parseTypeScript (node:internal/modules/typescript:74:16) {
  code: 'ERR_INTERNAL_ASSERTION'
}
`);
	if (process.env.C8CTL_TEST_FAKE_CRASH_MARKER !== "0") {
		process.stderr.write(
			"[ts-strip-diagnostics] type stripper crashed before the CLI started\n",
		);
	}
	process.exit(1);
}
process.stdout.write(`attempt ${count + 1}: ${readFileSync(0, "utf8")}`);
process.exit(0);
