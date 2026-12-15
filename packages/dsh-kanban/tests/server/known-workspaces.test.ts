/**
 * The known workspaces (the picker's list) and the route's `?workspaces` /
 * `?workspace=` queries: dsh's workspace.json and the TS engine's control roots
 * (cwd recovered from the records, checked against the root id = sha256(cwd)[0:16]);
 * a path off the list is refused with 0 reads.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { cwdOfControlRoot, knownWorkspaces, knownWorkspacesMemo, MAX_WORKSPACES, type KnownFs } from "../../src/server/known-workspaces.ts";
import { createViewHandler, forgetEngines, setKnownWorkspaces } from "../../src/server/route.ts";

const id16 = (cwd: string) => createHash("sha256").update(cwd).digest("hex").slice(0, 16);

function memFs(files: Record<string, string>): KnownFs {
  const norm = (p: string) => p.replace(/\/+$/, "");
  return {
    list: (path) => {
      const prefix = `${norm(path)}/`;
      const names = new Set<string>();
      for (const key of Object.keys(files)) if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split("/")[0] as string);
      return [...names];
    },
    read: (path) => files[norm(path)] ?? null,
    exists: (path) => Object.keys(files).some((k) => k === norm(path) || k.startsWith(`${norm(path)}/`)),
    size: (path) => (files[norm(path)] ?? "").length,
  };
}

const HOME = "/home/u";
const dshJson = (workspaces: Record<string, { path: string; title?: string }>) => JSON.stringify({ unit: { name: "workspace", version: 2 }, global: {}, tables: { workspaces } });

test("dsh's workspace list and the TS engine's control roots both feed the list, deduplicated and sorted", () => {
  const fs = memFs({
    [`${HOME}/.dsh/storages/workspace.json`]: dshJson({ a: { path: "/r/alpha", title: "alpha" }, b: { path: "/r/both", title: "both" }, c: { path: "/r/gone" } }),
    "/r/alpha/specs/001/tasks.md": "x",
    "/r/both/.specstride/lock": "x",
    "/r/core/specs/158/tasks.md": "x",
    [`${HOME}/.specstride/workspaces/${id16("/r/core")}/features/158/gate/phase1.1.binding.json`]: JSON.stringify({ cwd: "/r/core" }),
    [`${HOME}/.specstride/workspaces/${id16("/r/both")}/features/9/manifests/phase1.json`]: JSON.stringify({ nested: { cwd: "/r/both" } }),
  });
  const list = knownWorkspaces(fs, HOME, {});
  assert.deepEqual(list.map((w) => [w.title, w.path, w.sources.join("+")]), [
    ["alpha", "/r/alpha", "dsh"],
    ["both", "/r/both", "dsh+specstride"],
    ["core", "/r/core", "specstride"],
  ]);
});

test("a control root whose records name a cwd of another id is not trusted", () => {
  const fs = memFs({
    "/r/core/specs/1/tasks.md": "x",
    "/r/other/specs/1/tasks.md": "x",
    [`${HOME}/.specstride/workspaces/${id16("/r/core")}/features/1/gate/a.json`]: JSON.stringify({ cwd: "/r/other" }),
  });
  assert.equal(cwdOfControlRoot(fs, `${HOME}/.specstride/workspaces/${id16("/r/core")}`, id16("/r/core")), null);
  assert.deepEqual(knownWorkspaces(fs, HOME, {}), []);
});

test("relative, missing and spec-less paths are dropped; the list is bounded", () => {
  const ws: Record<string, { path: string }> = { rel: { path: "relative/dir" }, nospec: { path: "/r/plain" } };
  const files: Record<string, string> = { "/r/plain/README": "x" };
  for (let i = 0; i < MAX_WORKSPACES + 5; i += 1) {
    ws[`w${i}`] = { path: `/r/w${String(i).padStart(4, "0")}` };
    files[`/r/w${String(i).padStart(4, "0")}/specs/x`] = "x";
  }
  files[`${HOME}/.dsh/storages/workspace.json`] = dshJson(ws);
  const list = knownWorkspaces(memFs(files), HOME, {});
  assert.equal(list.length, MAX_WORKSPACES);
  assert.ok(list.every((w) => w.path.startsWith("/r/w")));
});

test("the memo recomputes at most once per ttl", () => {
  let calls = 0;
  const memo = knownWorkspacesMemo(() => { calls += 1; return []; }, 1000);
  memo(0); memo(500); memo(999);
  assert.equal(calls, 1);
  memo(1000);
  assert.equal(calls, 2);
});

/* ------------------------------- the route ------------------------------- */

const work = mkdtempSync(join(tmpdir(), "kanban-known-"));
after(() => rmSync(work, { recursive: true, force: true }));
const TASKS = ["# Tasks", "## Phase 1: Setup", "- [x] T001 a", "## Phase 2: Core", "- [ ] T002 b"].join("\n");
mkdirSync(join(work, "specs", "f1"), { recursive: true });
writeFileSync(join(work, "specs", "f1", "tasks.md"), TASKS);
mkdirSync(join(work, ".specstride", "features", "f1", "runs", "20261215-010000-1"), { recursive: true });
const runEnd = JSON.stringify({ event: "run_end", feature: "f1", run_id: "20261215-010000-1", outcome: "all_approved", time: "2026-12-15T02:00:00Z" });
writeFileSync(join(work, ".specstride", "features", "f1", "runs", "20261215-010000-1", "events.jsonl"), runEnd + "\n");
writeFileSync(join(work, ".specstride", "events.jsonl"), runEnd + "\n");

const handler = createViewHandler({ sessions: new Map(), sessionPersistence: { list: () => [] } });
const get = (query: string) => handler({ method: "GET", url: `/specstride/view?${query}`, headers: {} });

test("GET ?workspaces answers the known list", async () => {
  setKnownWorkspaces(() => [{ path: work, title: "work", sources: ["dsh"] }]);
  const r = await get("workspaces=1");
  assert.equal(r.status, 200);
  assert.equal(r.body.answer, "workspaces");
  assert.deepEqual(r.body.workspaces, [{ path: work, title: "work", sources: ["dsh"] }]);
});

test("GET ?workspace=<known path> reads that workspace without any session", async () => {
  forgetEngines();
  setKnownWorkspaces(() => [{ path: work, title: "work", sources: ["dsh"] }]);
  const prev = process.env.PATH;
  process.env.PATH = "/nonexistent"; // no engine on PATH: the reader answers
  try {
    const r = await get(`workspace=${encodeURIComponent(work)}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.answer, "view");
    const view = r.body.view as { classic?: { state: string }; runHistory?: { runs: unknown[] } };
    assert.equal(view.classic?.state, "ended");
    assert.equal(view.runHistory?.runs.length, 1);
  } finally {
    process.env.PATH = prev;
  }
});

test("GET ?workspace=<path off the list> is refused", async () => {
  setKnownWorkspaces(() => [{ path: work, title: "work", sources: ["dsh"] }]);
  const r = await get(`workspace=${encodeURIComponent("/etc")}`);
  assert.equal(r.status, 400);
  assert.equal(r.body.answer, "bad-request");
  assert.equal((await get("workspace=")).status, 400);
});

test("without workspace, a bad session id is still refused", async () => {
  assert.equal((await get("session=../x")).status, 400);
});
