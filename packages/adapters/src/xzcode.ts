import fs from "node:fs";
import path from "node:path";
import type {
  DiscoverOptions,
  NativeSessionRef,
  RawExtractedSession,
  SessionAdapter,
} from "@xzctx/contract";
import { extractPiFamilySession } from "./pi-family.js";
import { resolveHome } from "./utils.js";

interface SubagentRelation {
  parentId: string;
  role?: string;
}

function scanXzcodeSubagentLinks(sessionsRoot: string): {
  childToParent: Map<string, SubagentRelation>;
  parentToChildren: Map<string, Array<{ child_native_id: string; role?: string }>>;
} {
  const childToParent = new Map<string, SubagentRelation>();
  const parentToChildren = new Map<
    string,
    Array<{ child_native_id: string; role?: string }>
  >();

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return { childToParent, parentToChildren };
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || !ent.name.startsWith("ses_")) continue;
    const parentId = ent.name;
    const contactsDir = path.join(
      sessionsRoot,
      parentId,
      "plugins",
      "subagent",
      "runtime",
      "contacts",
    );
    if (!fs.existsSync(contactsDir)) continue;

    let files: string[];
    try {
      files = fs.readdirSync(contactsDir);
    } catch {
      continue;
    }

    for (const fn of files) {
      if (!fn.endsWith(".json")) continue;
      const childId = path.basename(fn, ".json");
      let role: string | undefined;
      for (const candidatePath of [
        path.join(contactsDir, fn),
        path.join(sessionsRoot, parentId, "plugins", "subagent", "runtime", "work", fn),
      ]) {
        if (role) break;
        try {
          const meta = JSON.parse(
            fs.readFileSync(candidatePath, "utf8"),
          ) as Record<string, unknown>;
          if (typeof meta.role === "string" && meta.role) role = meta.role;
          else if (typeof meta.agentName === "string" && meta.agentName) role = meta.agentName;
          else if (typeof meta.name === "string" && meta.name) role = meta.name;
        } catch {
          // ignore
        }
      }
      childToParent.set(childId, { parentId, role });
      const list = parentToChildren.get(parentId) ?? [];
      list.push({ child_native_id: childId, role });
      parentToChildren.set(parentId, list);
    }
  }

  return { childToParent, parentToChildren };
}

export class XzcodeAdapter implements SessionAdapter {
  readonly agent = "xzcode";
  private parentToChildren = new Map<
    string,
    Array<{ child_native_id: string; role?: string }>
  >();

  async *discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef> {
    const roots = opts?.roots ?? [
      path.join(resolveHome(opts?.homeDir), ".xzcode", "sessions"),
    ];

    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      const { childToParent, parentToChildren } = scanXzcodeSubagentLinks(root);
      for (const [p, children] of parentToChildren) {
        this.parentToChildren.set(p, children);
      }

      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const ent of entries) {
        if (!ent.isDirectory() || !ent.name.startsWith("ses_")) continue;
        const sessionFile = path.join(root, ent.name, "session.jsonl");
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(sessionFile);
        } catch {
          continue;
        }
        const rel = childToParent.get(ent.name);
        yield {
          agent: this.agent,
          native_id: ent.name,
          source_path: sessionFile,
          mtime_ms: stat.mtimeMs,
          size_bytes: stat.size,
          parent_native_id: rel?.parentId,
          subagent_role: rel?.role,
        };
      }
    }
  }

  async extract(ref: NativeSessionRef): Promise<RawExtractedSession | null> {
    return extractPiFamilySession({
      agent: this.agent,
      nativeId: ref.native_id,
      sourcePath: ref.source_path,
      lineage: ref.parent_native_id
        ? {
            parent_native_id: ref.parent_native_id,
            relation: "spawn",
            role: ref.subagent_role,
          }
        : undefined,
      spawnedChildren: this.parentToChildren.get(ref.native_id),
    });
  }
}
