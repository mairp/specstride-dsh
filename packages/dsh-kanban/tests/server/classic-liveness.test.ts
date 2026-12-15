/**
 * Classic (bash engine) run liveness from `.specstride/lock` + the event
 * stream, the per-workspace run history, and their effect on the reader's board.
 * One fixture per case: ended (run_end / run_stop), running (live JSON lock,
 * however silent), crashed (dead pid or reused pid, no run_end), legacy lock and
 * foreign host (time rule kept), the mkdir fallback, and the history list.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { classicLiveness, classicRunHistory, livenessBanner, lockState, MAX_HISTORY, parseLock } from "../../src/server/classic-liveness.ts";
import { readWorkspaceView, STALE_AFTER_MS, type FsPort } from "../../src/server/workspace-view.ts";
import type { ProcPort } from "../../src/server/run-detail.ts";
import { acceptView } from "../../src/shared/view-read.ts";
import { boardTree } from "../../src/shared/board-tree.ts";
import { serialize } from "../../src/shared/tree.ts";

const NOW = Date.parse("2026-12-15T06:00:00.000Z");
const HOST = "mairp";
const W = "/w";

function memFs(files: Record<string, string>): FsPort {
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

/** A /proc with the given pid → starttime (field 22) entries; every other pid is gone. */
function procOf(alive: Record<number, number>, zombie: ReadonlySet<number> = new Set()): ProcPort {
  return {
    stat: (pid) => {
      const st = alive[pid];
      if (st === undefined) return null;
      const fields = [zombie.has(pid) ? "Z" : "S", ...Array.from({ length: 18 }, () => "0"), String(st), "0", "0"];
      return `${pid} (bash orchestrator.sh) ${fields.join(" ")}`;
    },
    cmdline: () => null,
    bootMs: () => 0,
    ticks: 100,
  };
}

const ev = (o: Record<string, unknown>) => JSON.stringify(o);
const TASKS = ["# Tasks", "## Phase 1: Setup", "- [x] T001 a", "## Phase 2: Core", "- [ ] T002 b", "## Phase 3: Polish", "- [ ] T003 c"].join("\n");
const RUN = "20261215-010000-4242";
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const H = 60 * 60 * 1000;

/** A workspace whose newest classic run `RUN` of feature f1 is in phase 2. */
function workspace(extra: Record<string, string>, events: string[]): Record<string, string> {
  const stream = events.join("\n");
  return {
    [`${W}/specs/f1/tasks.md`]: TASKS,
    [`${W}/.specstride/events.jsonl`]: stream,
    [`${W}/.specstride/features/f1/runs/${RUN}/events.jsonl`]: stream,
    ...extra,
  };
}
const started = (msAgo: number) => [
  ev({ event: "run_start", feature: "f1", run_id: RUN, time: at(msAgo + 60_000) }),
  ev({ event: "phase_start", feature: "f1", run_id: RUN, phase: "2", time: at(msAgo) }),
];
const lockJson = (pid: number, starttime: number, host = HOST, runId = RUN) =>
  JSON.stringify({ pid, starttime, run_id: runId, host, started: at(5 * H) }) + "\n";
const lanes = (view: ReturnType<typeof readWorkspaceView>) => view.cards.filter((c) => c.feature === "f1").map((c) => `${c.phase}:${c.lane}${c.flags.stale ? "(stale)" : ""}`).join(" ");

test("parseLock reads the JSON owner record and refuses legacy content", () => {
  assert.deepEqual(parseLock(lockJson(7, 99)), { pid: 7, starttime: 99, runId: RUN, host: HOST, started: at(5 * H) });
  assert.equal(parseLock(`${RUN} 2026-12-15T01:00:00+04:00\n`), null);
  assert.equal(parseLock(""), null);
  assert.equal(parseLock("{broken"), null);
  assert.equal(parseLock(JSON.stringify({ pid: -1 })), null);
});

test("lockState: absent, live, dead, reused pid, zombie, legacy, foreign", () => {
  const p = `${W}/.specstride/lock`;
  assert.equal(lockState(memFs({}), procOf({}), p, HOST).state, "absent");
  assert.equal(lockState(memFs({ [p]: lockJson(10, 500) }), procOf({ 10: 500 }), p, HOST).state, "live");
  assert.equal(lockState(memFs({ [p]: lockJson(10, 500) }), procOf({}), p, HOST).state, "dead");
  assert.equal(lockState(memFs({ [p]: lockJson(10, 500) }), procOf({ 10: 501 }), p, HOST).state, "dead");
  assert.equal(lockState(memFs({ [p]: lockJson(10, 500) }), procOf({ 10: 500 }, new Set([10])), p, HOST).state, "dead");
  assert.equal(lockState(memFs({ [p]: `${RUN} 2026-12-15T01:00:00+04:00\n` }), procOf({}), p, HOST).state, "legacy");
  assert.equal(lockState(memFs({ [p]: lockJson(10, 500, "elsewhere") }), procOf({ 10: 500 }), p, HOST).state, "foreign");
});

test("run_end ⇒ ended, with the outcome and an 'ended N h ago' banner (a leftover legacy lock does not matter)", () => {
  const fs = memFs(workspace({ [`${W}/.specstride/lock`]: `${RUN} 2026-12-15T01:00:00+04:00\n` }, [
    ...started(5 * H),
    ev({ event: "run_end", feature: "f1", run_id: RUN, outcome: "all_approved", time: at(3 * H) }),
  ]));
  const live = classicLiveness(W, fs, procOf({}), HOST);
  assert.equal(live.state, "ended");
  assert.equal(live.outcome, "all_approved");
  assert.equal(live.lock, "legacy");
  assert.equal(livenessBanner(live, NOW), `ended 3 h ago — all_approved (run ${RUN}, f1)`);
  const view = readWorkspaceView(W, fs, NOW, "/home", procOf({}), HOST);
  assert.equal(view.classic?.state, "ended");
  assert.match(view.classic?.banner ?? "", /^ended 3 h ago — all_approved/);
  assert.equal(lanes(view), "1:approved 2:approved 3:approved");
  assert.ok(acceptView(view).ok);
});

test("run_stop ⇒ ended as 'stopped: <reason>', the phase pauses", () => {
  const fs = memFs(workspace({}, [...started(2 * H), ev({ event: "run_stop", feature: "f1", run_id: RUN, reason: "stop_flag", phase: "2", time: at(H) })]));
  const live = classicLiveness(W, fs, procOf({}), HOST);
  assert.equal(live.state, "ended");
  assert.equal(live.outcome, "stopped: stop_flag");
  const view = readWorkspaceView(W, fs, NOW, "/home", procOf({}), HOST);
  assert.equal(lanes(view), "1:approved 2:paused 3:queued");
  assert.equal(view.state, "idle");
});

test("live JSON lock ⇒ running, and a silent run is NOT flagged stale by the 2 h time rule", () => {
  const fs = memFs(workspace({ [`${W}/.specstride/lock`]: lockJson(4242, 123456) }, started(STALE_AFTER_MS + 3 * H)));
  const live = classicLiveness(W, fs, procOf({ 4242: 123456 }), HOST);
  assert.equal(live.state, "running");
  const view = readWorkspaceView(W, fs, NOW, "/home", procOf({ 4242: 123456 }), HOST);
  assert.equal(lanes(view), "1:approved 2:proposing 3:queued");
  assert.equal(view.state, "running");
  assert.match(view.classic?.banner ?? "", /^running — lock held by a live process/);
});

test("dead JSON lock and no run_end ⇒ crashed: the phase fails and an attention item names it", () => {
  const fs = memFs(workspace({ [`${W}/.specstride/lock`]: lockJson(4242, 123456) }, started(20 * 60_000)));
  const live = classicLiveness(W, fs, procOf({}), HOST);
  assert.equal(live.state, "crashed");
  assert.equal(live.outcome, "crashed");
  const view = readWorkspaceView(W, fs, NOW, "/home", procOf({}), HOST);
  assert.equal(lanes(view), "1:approved 2:failed 3:queued");
  assert.equal(view.state, "idle");
  assert.match(view.classic?.banner ?? "", /^crashed — the run's process is gone and no run_end was written; last event 20 min ago/);
  assert.ok(view.attention.some((a) => /run ended failed in phase 2/.test(a.oneLine) && /no run_end/.test(a.oneLine)));
});

test("a reused pid (alive, other starttime) is a dead lock ⇒ crashed", () => {
  const fs = memFs(workspace({ [`${W}/.specstride/lock`]: lockJson(4242, 123456) }, started(10 * 60_000)));
  assert.equal(classicLiveness(W, fs, procOf({ 4242: 999 }), HOST).state, "crashed");
});

test("legacy lock and no run_end ⇒ unknown: the time rule still decides (fresh = live, old = stale)", () => {
  const legacy = { [`${W}/.specstride/lock`]: `${RUN} 2026-12-15T01:00:00+04:00\n` };
  const fresh = memFs(workspace(legacy, started(10 * 60_000)));
  assert.equal(classicLiveness(W, fresh, procOf({}), HOST).state, "unknown");
  assert.equal(lanes(readWorkspaceView(W, fresh, NOW, "/home", procOf({}), HOST)), "1:approved 2:proposing 3:queued");
  const old = memFs(workspace(legacy, started(STALE_AFTER_MS + H)));
  assert.equal(lanes(readWorkspaceView(W, old, NOW, "/home", procOf({}), HOST)), "1:approved 2:proposing(stale) 3:queued");
  assert.equal(readWorkspaceView(W, old, NOW, "/home", procOf({}), HOST).classic?.banner, null);
});

test("no lock and no run_end ⇒ unknown (time rule)", () => {
  const fs = memFs(workspace({}, started(10 * 60_000)));
  const live = classicLiveness(W, fs, procOf({}), HOST);
  assert.equal(live.state, "unknown");
  assert.equal(live.lock, "absent");
});

test("a lock written on another host ⇒ unknown (its pid means nothing here)", () => {
  const fs = memFs(workspace({ [`${W}/.specstride/lock`]: lockJson(4242, 123456, "elsewhere") }, started(10 * 60_000)));
  const live = classicLiveness(W, fs, procOf({}), HOST);
  assert.equal(live.state, "unknown");
  assert.equal(live.lock, "foreign");
});

test("the mkdir fallback's lock.d/owner is read when there is no lock file", () => {
  const fs = memFs(workspace({ [`${W}/.specstride/lock.d/owner`]: lockJson(4242, 123456) }, started(10 * 60_000)));
  assert.equal(classicLiveness(W, fs, procOf({ 4242: 123456 }), HOST).state, "running");
  assert.equal(classicLiveness(W, fs, procOf({}), HOST).state, "crashed");
});

test("a live lock of a newer run whose events the root stream has not shown yet still reads running", () => {
  const next = "20261215-050000-777";
  const fs = memFs({
    ...workspace({ [`${W}/.specstride/lock`]: lockJson(777, 42, HOST, next) }, [...started(5 * H), ev({ event: "run_end", feature: "f1", run_id: RUN, outcome: "all_approved", time: at(4 * H) })]),
    [`${W}/.specstride/features/f1/runs/${next}/events.jsonl`]: ev({ event: "run_start", feature: "f1", run_id: next, time: at(60_000) }),
  });
  const live = classicLiveness(W, fs, procOf({ 777: 42 }), HOST);
  assert.equal(live.state, "running");
  assert.equal(live.runId, next);
});

test("run history: every run of every feature, newest first, with its outcome", () => {
  const r1 = "20261210-100000-1";
  const r2 = "20261212-090000-2";
  const fs = memFs(workspace({
    [`${W}/.specstride/lock`]: lockJson(4242, 123456),
    [`${W}/.specstride/features/f1/runs/${r1}/events.jsonl`]: [ev({ event: "run_start", run_id: r1, feature: "f1" }), ev({ event: "run_end", run_id: r1, outcome: "all_approved", time: "2026-12-10T12:00:00Z" })].join("\n"),
    [`${W}/.specstride/features/f2/runs/${r2}/events.jsonl`]: [ev({ event: "run_start", run_id: r2, feature: "f2" }), ev({ event: "run_stop", run_id: r2, reason: "wall_budget", time: "2026-12-12T10:00:00Z" })].join("\n"),
    [`${W}/.specstride/features/f2/runs/20261211-000000-3/events.jsonl`]: ev({ event: "run_start", run_id: "20261211-000000-3", feature: "f2" }),
  }, started(10 * 60_000)));
  const live = classicLiveness(W, fs, procOf({ 4242: 123456 }), HOST);
  const { runs, omitted } = classicRunHistory(W, fs, live);
  assert.equal(omitted, 0);
  assert.deepEqual(runs.map((r) => `${r.runId} ${r.feature} ${r.outcome}`), [
    `${RUN} f1 running`,
    `${r2} f2 stopped: wall_budget`,
    `20261211-000000-3 f2 no end recorded`,
    `${r1} f1 all_approved`,
  ]);
  assert.equal(runs[3]?.startedAt, "2026-12-10T10:00:00");
  assert.equal(runs[3]?.endedAt, "2026-12-10T12:00:00.000Z");
  const view = readWorkspaceView(W, fs, NOW, "/home", procOf({ 4242: 123456 }), HOST);
  assert.equal(view.runHistory?.runs.length, 4);
  assert.ok(acceptView(view).ok);
});

test("run history is bounded and counts the rest", () => {
  const files: Record<string, string> = { [`${W}/specs/f1/tasks.md`]: TASKS };
  for (let i = 0; i < MAX_HISTORY + 7; i += 1) {
    const id = `202612${String(1 + (i % 28)).padStart(2, "0")}-${String(100000 + i)}-${i}`;
    files[`${W}/.specstride/features/f1/runs/${id}/events.jsonl`] = ev({ event: "run_end", run_id: id, outcome: "all_approved" });
  }
  const { runs, omitted } = classicRunHistory(W, memFs(files), null);
  assert.equal(runs.length, MAX_HISTORY);
  assert.equal(omitted, 7);
  const sorted = [...runs].map((r) => r.runId).sort().reverse();
  assert.deepEqual(runs.map((r) => r.runId), sorted, "newest first");
});

test("the board prints the classic line and a run-history list, as text only", () => {
  const fs = memFs(workspace({}, [...started(5 * H), ev({ event: "run_end", feature: "f1", run_id: RUN, outcome: "all_approved", time: at(3 * H) })]));
  const view = readWorkspaceView(W, fs, NOW, "/home", procOf({}), HOST);
  const text = serialize(boardTree(view));
  assert.match(text, /Classic run: ended 3 h ago — all_approved/);
  assert.match(text, /"data-run-history":""/);
  assert.match(text, /Run history \(1 run\)/);
  assert.match(text, new RegExp(`${RUN} · f1 · all_approved · ended`));
});

test("a view without classic facts renders no classic line and no history (fixture views unchanged)", () => {
  const view = readWorkspaceView(W, memFs({ [`${W}/specs/f1/tasks.md`]: TASKS }), NOW, "/home", procOf({}), HOST);
  assert.equal(view.classic, undefined);
  assert.equal(view.runHistory, undefined);
  const text = serialize(boardTree(view));
  assert.doesNotMatch(text, /Classic run|data-run-history/);
});
