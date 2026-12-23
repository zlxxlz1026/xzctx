import fs from "node:fs";
import path from "node:path";
import type {
  DiscoverOptions,
  NativeSessionRef,
  RawExtractedSession,
  SessionAdapter,
} from "@xzctx/contract";
import { extractPiFamilySession } from "./pi-family.js";
import { resolveHome, resolveMungedCwd, walkFiles } from "./utils.js";

export class PiAdapter implements SessionAdapter {
  readonly agent = "pi";

  async *discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef> {
    const defaultRoot =
      process.env.PI_CODING_AGENT_SESSION_DIR?.trim() ||
      (process.env.PI_CODING_AGENT_DIR?.trim()
        ? path.join(process.env.PI_CODING_AGENT_DIR.trim(), "sessions")
        : path.join(resolveHome(opts?.homeDir), ".pi", "agent", "sessions"));
    const roots = opts?.roots ?? [defaultRoot];

    for (const root of roots) {
      for await (const filePath of walkFiles(root, (_, name) =>
        name.endsWith(".jsonl"),
      )) {
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(filePath);
        } catch {
          continue;
        }
        const stem = path.basename(filePath, ".jsonl");
        // Pi filename format: <ISO-timestamp>_<uuid>.jsonl
        const underscore = stem.indexOf("_");
        const nativeId = underscore !== -1 ? stem.slice(underscore + 1) : stem;
        yield {
          agent: this.agent,
          native_id: nativeId,
          source_path: filePath,
          mtime_ms: stat.mtimeMs,
          size_bytes: stat.size,
        };
      }
    }
  }

  async extract(ref: NativeSessionRef): Promise<RawExtractedSession | null> {
    const parentDirName = path.basename(path.dirname(ref.source_path));
    const fallbackCwd = resolveMungedCwd(parentDirName);
    return extractPiFamilySession({
      agent: this.agent,
      nativeId: ref.native_id,
      sourcePath: ref.source_path,
      fallbackCwd,
    });
  }
}
