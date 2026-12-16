import { appendFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";

const realSpawn = childProcess.spawn;

childProcess.spawn = function (command, args, options) {
  const secretCommandIndex = Array.isArray(args) ? args.indexOf("secrets") : -1;
  if (
    secretCommandIndex < 0 ||
    args[secretCommandIndex + 1] !== "set" ||
    !args.includes("--stdin")
  ) {
    return realSpawn.call(this, command, args, options);
  }

  const child = new EventEmitter();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  const name = args[secretCommandIndex + 2];
  let value = "";
  child.stdin.setEncoding("utf-8");
  child.stdin.on("data", (chunk) => {
    value += chunk;
  });
  child.stdin.once("end", () => {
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
    child.stderr.end();
    child.emit("close", 0);
  });
  return child;
};

syncBuiltinESMExports();
