/**
 * The known workspaces: the directories the Kanban tab can show without an
 * open dsh session in them (the workspace picker).
 *
 * Sources, all read-only:
 *  - `~/.dsh/storages/workspace.json`: dsh's own workspace list
 *    (`tables.workspaces.<id>.path` / `.title`);
 *  - `~/.specstride/workspaces/<id>` (and the XDG form): the TS engine's control
 *    roots. A root names no path, so its records are searched for a `"cwd"`
 *    whose sha256 starts with the root's id (`<id>` = sha256(cwd)[0:16]).
 *
 * A path is kept when it is absolute, exists, and holds `specs/` or
 * `.specstride/`. The list is the ONLY set of paths the route accepts as
 * `?workspace=`: the picker can never be pointed at an arbitrary directory.
 * Pure over a small filesystem port; bounded.
 */
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";

export type KnownFs = {
  list: (path: string) => string[];
  read: (path: string) => string | null;
  exists: (path: string) => boolean;
  size: (path: string) => number;
};

export type KnownWorkspace = { path: string; title: string; sources: string[] };

export const MAX_WORKSPACES = 200;
/** Records read per control root while looking for its cwd. */
const PROBES_PER_ROOT = 8;
const JSON_CAP = 2 * 1024 * 1024;
const PROBE_CAP = 256 * 1024;
const ROOT_ID = /^[0-9a-f]{16,64}$/;
const CWD_FIELD = /"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/g;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

function usable(fs: KnownFs, path: unknown): path is string {
  if (typeof path !== "string" || path === "" || path.length > 4096 || !isAbsolute(path) || path.includes("\0")) return false;
  return fs.exists(join(path, "specs")) || fs.exists(join(path, ".specstride"));
}

function titleOf(path: string): string {
  const parts = path.split("/").filter((p) => p !== "");
  return parts[parts.length - 1] ?? path;
}

/** dsh's workspace list. */
function dshWorkspaces(fs: KnownFs, home: string): { path: string; title: string | null }[] {
  const file = join(home, ".dsh", "storages", "workspace.json");
  if (fs.size(file) > JSON_CAP) return [];
  const raw = fs.read(file);
  if (raw === null) return [];
  try {
    const tables = (JSON.parse(raw) as { tables?: { workspaces?: Record<string, { path?: unknown; title?: unknown }> } }).tables;
    return Object.values(tables?.workspaces ?? {})
      .filter((w) => typeof w?.path === "string")
      .map((w) => ({ path: w.path as string, title: typeof w.title === "string" && w.title !== "" ? w.title : null }));
  } catch {
    return [];
  }
}

/** The cwd of one TS-engine control root, found in its records and checked against the root's id. */
export function cwdOfControlRoot(fs: KnownFs, root: string, id: string): string | null {
  const candidates: string[] = [];
  const features = join(root, "features");
  for (const feature of fs.list(features).sort()) {
    for (const sub of ["gate", "manifests"]) {
      for (const name of fs.list(join(features, feature, sub)).sort()) {
        if (name.endsWith(".json")) candidates.push(join(features, feature, sub, name));
        if (candidates.length >= PROBES_PER_ROOT) break;
      }
      if (candidates.length >= PROBES_PER_ROOT) break;
    }
    if (candidates.length >= PROBES_PER_ROOT) break;
  }
  for (const file of candidates) {
    if (fs.size(file) > PROBE_CAP) continue;
    const text = fs.read(file);
    if (text === null) continue;
    for (const match of text.matchAll(CWD_FIELD)) {
      let cwd: string;
      try {
        cwd = JSON.parse(`"${match[1] as string}"`) as string;
      } catch {
        continue;
      }
      if (sha(cwd).startsWith(id)) return cwd;
    }
  }
  return null;
}

/** The TS engine's control roots and the workspaces they belong to. */
function specstrideWorkspaces(fs: KnownFs, home: string, env: Record<string, string | undefined>): string[] {
  const xdg = env.XDG_STATE_HOME ?? join(home, ".local", "state");
  const out: string[] = [];
  for (const base of [join(home, ".specstride", "workspaces"), join(xdg, "specstride", "workspaces")]) {
    for (const id of fs.list(base).sort()) {
      if (!ROOT_ID.test(id)) continue;
      const cwd = cwdOfControlRoot(fs, join(base, id), id);
      if (cwd !== null) out.push(cwd);
    }
  }
  return out;
}

/** Every known workspace, sorted by title then path, bounded to MAX_WORKSPACES. */
export function knownWorkspaces(fs: KnownFs, home: string, env: Record<string, string | undefined> = process.env): KnownWorkspace[] {
  const byPath = new Map<string, KnownWorkspace>();
  const add = (path: string, title: string | null, source: string): void => {
    const existing = byPath.get(path);
    if (existing !== undefined) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      return;
    }
    if (!usable(fs, path)) return;
    byPath.set(path, { path, title: (title ?? titleOf(path)).slice(0, 120), sources: [source] });
  };
  for (const w of dshWorkspaces(fs, home)) add(w.path, w.title, "dsh");
  for (const path of specstrideWorkspaces(fs, home, env)) add(path, null, "specstride");
  return [...byPath.values()]
    .sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path))
    .slice(0, MAX_WORKSPACES);
}

/** A memo of `knownWorkspaces` for the route: recomputed at most once per `ttlMs`. */
export function knownWorkspacesMemo(compute: () => KnownWorkspace[], ttlMs = 60_000): (now?: number) => KnownWorkspace[] {
  let at = Number.NEGATIVE_INFINITY;
  let value: KnownWorkspace[] = [];
  return (now = Date.now()) => {
    if (now - at >= ttlMs) {
      value = compute();
      at = now;
    }
    return value;
  };
}
