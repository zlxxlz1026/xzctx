#!/usr/bin/env node
import { runCli } from "./index.js";

const [majorStr, minorStr] = process.versions.node.split(".");
const major = Number.parseInt(majorStr ?? "0", 10);
const minor = Number.parseInt(minorStr ?? "0", 10);
if (major < 22 || (major === 22 && minor < 15)) {
  process.stderr.write(
    `xzctx requires Node.js >= 22.15.0 (built-in node:sqlite & zstd support); found v${process.versions.node}.\n`,
  );
  process.exitCode = 1;
} else {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`xzctx error: ${msg}\n`);
      process.exitCode = 1;
    });
}
