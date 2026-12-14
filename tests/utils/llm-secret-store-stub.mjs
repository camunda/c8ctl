import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";

const realSpawn = childProcess.spawn;

// Optional store of "present" secret names (a JSON array), shared across
// the child processes of a test: `set` adds, `list` prints, `delete`
// removes. Tests that only exercise `set` leave it unset.
const stateFile = process.env.C8CTL_LLM_SECRET_STATE_FILE;

function readState() {
  if (!stateFile || !existsSync(stateFile)) return [];
  return JSON.parse(readFileSync(stateFile, "utf-8"));
}

function writeState(names) {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(names));
}

function fakeExit(child, code, { stdout = "", stderr = "" } = {}) {
  // c8run's secrets passthrough inherits stdin/stdout, so the stand-in
  // writes to this process's own streams; stderr is piped to the caller.
  process.nextTick(() => {
    child.stderr.end(stderr);
    if (stdout.length > 0) {
      process.stdout.write(stdout, () => child.emit("close", code));
    } else {
      child.emit("close", code);
    }
  });
}

childProcess.spawn = function (command, args, options) {
  if (!Array.isArray(args) || args[0] !== "secrets") {
    return realSpawn.call(this, command, args, options);
  }

  if (args[1] === "list") {
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    const names = readState();
    fakeExit(child, 0, {
      stdout: names.length > 0 ? `${names.join("\n")}\n` : "",
    });
    return child;
  }

  if (args[1] === "delete") {
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    const name = args[2];
    if (process.env.C8CTL_LLM_SECRET_DELETE_FAIL_NAME === name) {
      fakeExit(child, 1, { stderr: `stubbed secret store failure\n` });
      return child;
    }
    const names = readState();
    if (!names.includes(name)) {
      fakeExit(child, 1, { stderr: `secret "${name}" does not exist\n` });
      return child;
    }
    writeState(names.filter((entry) => entry !== name));
    fakeExit(child, 0);
    return child;
  }

  if (args[1] !== "set" || !args.includes("--stdin")) {
    return realSpawn.call(this, command, args, options);
  }

  const child = new EventEmitter();
  child.stderr = new PassThrough();
  const name = args[2];
  let value = "";
  process.stdin.setEncoding("utf-8");
  process.stdin.on("data", (chunk) => {
    value += chunk;
  });
  process.stdin.once("end", () => {
    if (process.env.C8CTL_LLM_SECRET_FAIL_NAME === name) {
      child.stderr.write(
        `Secret store rejected ${Buffer.from(value).toString("base64")}`,
      );
      child.stderr.end();
      child.emit("close", 1);
      return;
    }
    const captureFile = process.env.C8CTL_LLM_SECRET_CAPTURE_FILE;
    if (captureFile) {
      appendFileSync(
        captureFile,
        `${JSON.stringify({ name, value: value.replace(/\r?\n$/, "") })}\n`,
      );
    }
    writeState([...new Set([...readState(), name])]);
    child.stderr.end();
    child.emit("close", 0);
  });
  return child;
};

syncBuiltinESMExports();
