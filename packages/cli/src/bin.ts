#!/usr/bin/env node
import { runCli } from "./index.js";

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`xzctx error: ${msg}\n`);
    process.exitCode = 1;
  });
