/**
 * The workspace picker: the pure tree (button before the list is loaded, a
 * select after), the list validation, the delegated click/change, and the pane
 * switching its poller from `?session=` to `?workspace=`. No request is made for
 * the list until the picker is opened.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { afterEach, beforeEach } from "node:test";
import { pickerList, pickerTree, SESSION_OPTION } from "../../src/shared/picker-tree.ts";
import { serialize } from "../../src/shared/tree.ts";
import { openPane, pickerEvent } from "../../src/client/index.ts";

test("before the list is loaded the picker is one button", () => {
  const text = serialize(pickerTree({ workspace: null, known: null }, "ssk-00000000"));
  assert.match(text, /"data-kanban-pick":""/);
  assert.match(text, /Other workspace…/);
  assert.doesNotMatch(text, /select/);
});

test("once loaded it is a select: the session's own workspace first, then every known one", () => {
  const tree = pickerTree({ workspace: "/r/b", known: [{ path: "/r/a", title: "a" }, { path: "/r/b", title: "b" }] }, "ssk-00000000");
  const select = tree.children[0]!;
  assert.equal(select.tag, "select");
  assert.equal(select.attrs.defaultValue, "/r/b");
  assert.deepEqual(select.children.map((o) => [o.attrs.value, o.text]), [["", SESSION_OPTION], ["/r/a", "a — /r/a"], ["/r/b", "b — /r/b"]]);
});

test("pickerList accepts only a workspaces answer and keeps valid rows", () => {
  assert.equal(pickerList({ answer: "view" }), null);
  assert.equal(pickerList(null), null);
  assert.deepEqual(pickerList({ answer: "workspaces", workspaces: [{ path: "/a", title: "A" }, { path: 3 }, null, { path: "/b" }] }), [
    { path: "/a", title: "A" },
    { path: "/b", title: "/b" },
  ]);
});

test("pickerEvent: a click on the button opens the picker; a change of the select picks", () => {
  const calls: string[] = [];
  const pane = { openPicker: () => calls.push("open"), pick: (p: string | null) => calls.push(`pick ${p}`) };
  const button = { closest: (s: string) => (s === "[data-kanban-pick]" ? button : null) };
  assert.equal(pickerEvent({ type: "click", target: button }, pane), true);
  const select = { value: "/r/a", closest: (s: string) => (s === "[data-kanban-workspace]" ? select : null) };
  assert.equal(pickerEvent({ type: "change", target: select }, pane), true);
  const card = { closest: () => null };
  assert.equal(pickerEvent({ type: "click", target: card }, pane), false);
  assert.deepEqual(calls, ["open", "pick /r/a"]);
});

/* ---------------------------------- the pane ---------------------------------- */

let requests: string[];
let realFetch: typeof fetch;
const TOKEN = "A".repeat(43);
const doc = {
  querySelector: (sel: string) => (sel.includes("specstride-view-token") ? { getAttribute: () => TOKEN } : null),
  createElement: (tag: string) => ({ tag, setAttribute() {}, remove() {} }),
};
const container = { ownerDocument: doc, appendChild() {} };
const pending: (() => void)[] = [];
const timers = { setTimeout: (fn: () => void) => { pending.push(fn); return pending.length; }, clearTimeout() {} };

beforeEach(() => {
  requests = [];
  realFetch = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = (async (url: unknown) => {
    requests.push(String(url));
    if (String(url).includes("workspaces=1")) return { json: async () => ({ answer: "workspaces", workspaces: [{ path: "/r/core", title: "core" }] }) };
    return { json: async () => ({ answer: "no-run" }) };
  }) as typeof fetch;
});
afterEach(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

test("the pane asks for the list only when opened, then polls the picked workspace by path", async () => {
  const updates: unknown[] = [];
  const react = { createElement: (...args: unknown[]) => args };
  const pane = openPane({ container, update: (e) => updates.push(e) }, "sess-1", () => react, timers);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(requests.map((u) => new URL(u, "http://x").searchParams.get("session")), ["sess-1"]);
  pane.openPicker?.();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(requests.some((u) => u.includes("workspaces=1")), "the list was requested on open");
  assert.ok(JSON.stringify(updates[updates.length - 1]).includes("/r/core"), "the select shows the known workspace");
  pane.pick?.("/r/core");
  await new Promise((r) => setTimeout(r, 10));
  const last = new URL(requests[requests.length - 1]!, "http://x");
  assert.equal(last.searchParams.get("workspace"), "/r/core");
  assert.equal(last.searchParams.get("session"), null);
  pane.pick?.(null);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(new URL(requests[requests.length - 1]!, "http://x").searchParams.get("session"), "sess-1");
  pane.dispose();
});
