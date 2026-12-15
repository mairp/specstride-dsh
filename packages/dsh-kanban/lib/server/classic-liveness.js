/**
 * Classic (bash engine, `orchestrator.sh`) run liveness and run history.
 *
 * The bash engine flocks `.specstride/lock` for the whole run. Since the
 * orchestrator's JSON lock record (specstride PR "JSON owner record in
 * .specstride/lock"), the file holds ONE line
 *   {"pid":N,"starttime":T,"run_id":"…","host":"…","started":"<ISO>"}
 * (`starttime` = `/proc/<pid>/stat` field 22, clock ticks since boot) and is
 * removed on exit after `run_end`/`run_stop`. Older runs left `<run_id> <date>`
 * behind for good (legacy), which says nothing about liveness.
 *
 * `classicLiveness(cwd)`, newest classic run of the workspace:
 *   - an end event (`run_end`, or `run_stop`) for the run ⇒ `ended`;
 *   - a JSON lock whose pid is alive with the recorded starttime ⇒ `running`
 *     (no time rule: a long proposer pass is not "stale");
 *   - a JSON lock whose pid is gone or reused, and no end event ⇒ `crashed`;
 *   - a legacy lock, no lock, or a lock from another host ⇒ `unknown`: the
 *     caller keeps the time rule (`STALE_AFTER_MS`).
 *
 * `classicRunHistory(cwd)`: every run directory under
 * `.specstride/features/<f>/runs/<run_id>/`, newest first, with its outcome.
 * Pure over the filesystem and /proc ports, so tests inject both.
 */
import { join } from "node:path";
import { hostname } from "node:os";
                                                

                         
                                   
                                        
                                    
                                 
                                                                             
                                                        
  

                                                                          
                                                                                                                                      

                               
                                                     
                                                                              
                       
                         
                                                                                   
                         
                                                                                     
                    
                  
  

                          
                
                  
                           
                         
                  
  

/** Bound on the run history list. */
export const MAX_HISTORY = 50;
/** Bytes read from the end of a run's events.jsonl to find its end event. */
const TAIL_BYTES = 16 * 1024;
const LOCK_CAP = 4 * 1024;
const RUN_ID = /^[\w.-]{1,80}$/;
const CLASSIC_RUN_ID = /^(\d{8})-(\d{6})-\d+$/;

                                                                                                                                            

function toEv(line        )            {
  try {
    const r = JSON.parse(line)                           ;
    if (typeof r !== "object" || r === null || typeof r.event !== "string") return null;
    const time = typeof r.time === "string" ? Date.parse(r.time) : Number.NaN;
    const ts = typeof r.ts === "string" ? Number.parseFloat(r.ts) * 1000 : Number.NaN;
    return {
      event: r.event,
      runId: typeof r.run_id === "string" ? r.run_id : null,
      feature: typeof r.feature === "string" ? r.feature : null,
      at: Number.isFinite(time) ? time : Number.isFinite(ts) ? ts : null,
      outcome: typeof r.outcome === "string" ? r.outcome : null,
      reason: typeof r.reason === "string" ? r.reason : null,
    };
  } catch {
    return null;
  }
}

function evs(text               )       {
  if (text === null) return [];
  const out       = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const e = toEv(line);
    if (e !== null) out.push(e);
  }
  return out;
}

function tailOf(fs           , path        , bytes        )                {
  if (fs.tail !== undefined) return fs.tail(path, bytes);
  const text = fs.read(path);
  if (text === null || text.length <= bytes) return text;
  const cut = text.slice(text.length - bytes);
  return cut.slice(cut.indexOf("\n") + 1);
}

/** The outcome an end event names: `run_end.outcome`, or `stopped: <reason>` for `run_stop`. */
export function endOutcome(e                                                                  )                {
  if (e.event === "run_end") return e.outcome ?? "ended";
  if (e.event === "run_stop") return e.reason === null ? "stopped" : `stopped: ${e.reason}`;
  return null;
}

/** Parse a lock file: a JSON owner record, or null for legacy/empty/unreadable content. */
export function parseLock(text               )                    {
  if (text === null) return null;
  const line = text.trim();
  if (!line.startsWith("{")) return null;
  try {
    const o = JSON.parse(line)                           ;
    const pid = typeof o.pid === "number" && Number.isInteger(o.pid) && o.pid > 0 ? o.pid : null;
    if (pid === null) return null;
    return {
      pid,
      starttime: typeof o.starttime === "number" && Number.isInteger(o.starttime) ? o.starttime : null,
      runId: typeof o.run_id === "string" && RUN_ID.test(o.run_id) ? o.run_id : null,
      host: typeof o.host === "string" ? o.host : null,
      started: typeof o.started === "string" ? o.started : null,
    };
  } catch {
    return null;
  }
}

/** Field 22 (starttime) of a `/proc/<pid>/stat` line, or null; a zombie counts as gone. */
function starttimeOf(stat               )                         {
  if (stat === null) return "gone";
  const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (after[0] === "Z" || after[0] === "X") return "gone";
  const ticks = Number.parseInt(after[19] ?? "", 10);
  return Number.isFinite(ticks) ? ticks : null;
}

/** Classify a lock file at `path`. */
export function lockState(fs           , proc          , path        , host         = hostname())                                                  {
  if (!fs.exists(path)) return { state: "absent", record: null };
  if (fs.size(path) > LOCK_CAP) return { state: "legacy", record: null };
  const record = parseLock(fs.read(path));
  if (record === null) return { state: "legacy", record: null };
  if (record.host !== null && record.host !== host) return { state: "foreign", record };
  const st = starttimeOf(proc.stat(record.pid));
  if (st === "gone") return { state: "dead", record };
  if (record.starttime === null || st === null) return { state: "live", record };
  return { state: st === record.starttime ? "live" : "dead", record };
}

/** The lock of a workspace: `.specstride/lock`, or the mkdir fallback's `.specstride/lock.d/owner`. */
function workspaceLock(fs           , proc          , cwd        , host        )                                                  {
  const file = lockState(fs, proc, join(cwd, ".specstride", "lock"), host);
  if (file.state !== "absent") return file;
  return lockState(fs, proc, join(cwd, ".specstride", "lock.d", "owner"), host);
}

/** The run directory of a classic run id (any feature), or null. */
function runDirOf(fs           , cwd        , runId        )                                          {
  const features = join(cwd, ".specstride", "features");
  for (const feature of fs.list(features)) {
    const dir = join(features, feature, "runs", runId);
    if (fs.exists(join(dir, "events.jsonl"))) return { feature, dir };
  }
  return null;
}

/**
 * The liveness of the workspace's newest classic run. `events` is the parsed
 * root `.specstride/events.jsonl` (the symlink to the last run's stream), when
 * the caller already read it; otherwise it is read here (tail only).
 */
export function classicLiveness(
  cwd        ,
  fs           ,
  proc          ,
  host         = hostname(),
  events                                                                                                                                                ,
)                  {
  const stream       = events === undefined
    ? evs(tailOf(fs, join(cwd, ".specstride", "events.jsonl"), TAIL_BYTES))
    : events.map((e) => ({ ...e, reason: e.reason ?? null }));
  const lock = workspaceLock(fs, proc, cwd, host);
  // The run in question: the lock's (when it names one), else the newest in the stream.
  let runId                = lock.record?.runId ?? null;
  if (runId === null) for (const e of stream) if (e.runId !== null) runId = e.runId;
  if (runId === null) return { state: "unknown", runId: null, feature: null, outcome: null, at: null, lock: lock.state };

  let mine = stream.filter((e) => e.runId === runId);
  if (mine.length === 0) {
    // The root stream already moved on (or is absent): read the run's own file.
    const where = runDirOf(fs, cwd, runId);
    if (where !== null) mine = evs(tailOf(fs, join(where.dir, "events.jsonl"), TAIL_BYTES)).filter((e) => e.runId === null || e.runId === runId);
  }
  let feature                = null;
  let lastAt                = null;
  let end            = null;
  for (const e of mine) {
    if (e.feature !== null) feature = e.feature;
    if (e.at !== null) lastAt = e.at;
    if (e.event === "run_end" || e.event === "run_stop") end = e;
  }
  if (end !== null) {
    return { state: "ended", runId, feature, outcome: endOutcome(end), at: end.at ?? lastAt, lock: lock.state };
  }
  // A live lock speaks for the run it names; a lock of another run (an older
  // one that died) says nothing about this run.
  const lockIsThisRun = lock.record !== null && (lock.record.runId === null || lock.record.runId === runId);
  if (lock.state === "live" && lockIsThisRun) return { state: "running", runId, feature, outcome: null, at: lastAt, lock: lock.state };
  if (lock.state === "dead" && lockIsThisRun) return { state: "crashed", runId, feature, outcome: "crashed", at: lastAt, lock: lock.state };
  return { state: "unknown", runId, feature, outcome: null, at: lastAt, lock: lock.state };
}

function isoOfRunId(runId        )                {
  const m = CLASSIC_RUN_ID.exec(runId);
  if (m === null) return null;
  const d = m[1]          ;
  const t = m[2]          ;
  // The run id carries the host's local time without a zone: shown as written.
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`;
}

/**
 * Every classic run of the workspace, newest first (by run id, which starts
 * with the local start time), bounded to MAX_HISTORY. The outcome of a run
 * without an end event comes from `live` (the newest run's liveness):
 * `running`, `crashed`, or `no end recorded`.
 */
export function classicRunHistory(cwd        , fs           , live                         )                                          {
  const features = join(cwd, ".specstride", "features");
  const all                                                    = [];
  for (const feature of fs.list(features)) {
    for (const runId of fs.list(join(features, feature, "runs"))) {
      if (!RUN_ID.test(runId)) continue;
      all.push({ runId, feature, dir: join(features, feature, "runs", runId) });
    }
  }
  all.sort((a, b) => (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0));
  const runs               = [];
  for (const r of all.slice(0, MAX_HISTORY)) {
    const tail = evs(tailOf(fs, join(r.dir, "events.jsonl"), TAIL_BYTES));
    let end            = null;
    let lastAt                = null;
    for (const e of tail) {
      if (e.runId !== null && e.runId !== r.runId) continue;
      if (e.at !== null) lastAt = e.at;
      if (e.event === "run_end" || e.event === "run_stop") end = e;
    }
    let outcome        ;
    if (end !== null) outcome = endOutcome(end) ?? "ended";
    else if (live !== undefined && live !== null && live.runId === r.runId && (live.state === "running" || live.state === "crashed")) outcome = live.state;
    else outcome = "no end recorded";
    const endAt = end?.at ?? null;
    runs.push({
      runId: r.runId,
      feature: r.feature,
      startedAt: isoOfRunId(r.runId),
      endedAt: endAt === null ? (end === null ? null : lastAt === null ? null : new Date(lastAt).toISOString()) : new Date(endAt).toISOString(),
      outcome: outcome.slice(0, 80),
    });
  }
  return { runs, omitted: Math.max(0, all.length - MAX_HISTORY) };
}

/** "ended 3 h ago — all_approved" / "crashed 20 min ago — no run_end" / "running", or null when unknown. */
export function livenessBanner(live                 , now        )                {
  const ago = (at               )         => {
    if (at === null) return "";
    const mins = Math.max(0, Math.round((now - at) / 60_000));
    if (mins < 60) return ` ${mins} min ago`;
    const hours = Math.round(mins / 60);
    if (hours < 48) return ` ${hours} h ago`;
    return ` ${Math.round(hours / 24)} d ago`;
  };
  const run = live.runId === null ? "" : ` (run ${live.runId}${live.feature === null ? "" : `, ${live.feature}`})`;
  switch (live.state) {
    case "ended":
      return `ended${ago(live.at)} — ${live.outcome ?? "ended"}${run}`;
    case "crashed":
      return `crashed — the run's process is gone and no run_end was written; last event${ago(live.at)}${run}`;
    case "running":
      return `running — lock held by a live process${run}`;
    default:
      return null;
  }
}
