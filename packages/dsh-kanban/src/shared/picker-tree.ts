/**
 * The workspace picker above the board: show the Kanban of any known workspace
 * (dsh's workspace list and the TS engine's control roots, served by the route
 * as `?workspaces`), not only the open session's. Pure: equal input, equal tree.
 *
 * Before the list is loaded it is one button (`data-kanban-pick`); once loaded,
 * one `<select data-kanban-workspace>` whose first option is the session's own
 * workspace (value ""). No handler travels through the tree: the pane's wrapper
 * delegates the click and the change.
 */
import { el, txt, type Node } from "./tree.ts";

export type PickerWorkspace = { path: string; title: string };
export type PickerState = { workspace: string | null; known: readonly PickerWorkspace[] | null; error?: string | null };

export const SESSION_OPTION = "This session's workspace";

/** The known-workspace list of a `?workspaces` answer, validated and bounded; null when the answer is not one. */
export function pickerList(answer: unknown): PickerWorkspace[] | null {
  const a = answer as { answer?: unknown; workspaces?: unknown } | null;
  if (a === null || typeof a !== "object" || a.answer !== "workspaces" || !Array.isArray(a.workspaces)) return null;
  const out: PickerWorkspace[] = [];
  for (const w of a.workspaces as unknown[]) {
    const r = w as { path?: unknown; title?: unknown } | null;
    if (r === null || typeof r !== "object" || typeof r.path !== "string" || r.path === "") continue;
    out.push({ path: r.path, title: typeof r.title === "string" && r.title !== "" ? r.title : r.path });
    if (out.length >= 200) break;
  }
  return out;
}

export function pickerTree(state: PickerState, prefix: string): Node {
  const parts: Node[] = [];
  if (state.known === null) {
    parts.push(txt("button", { type: "button", "data-kanban-pick": "", class: `${prefix}-picker-button` },
      state.workspace === null ? "Other workspace…" : `Workspace: ${state.workspace} — change`));
  } else {
    const options: Node[] = [txt("option", { value: "" }, SESSION_OPTION)];
    const listed = state.known.some((w) => w.path === state.workspace);
    if (state.workspace !== null && !listed) options.push(txt("option", { value: state.workspace }, state.workspace));
    for (const w of state.known) options.push(txt("option", { value: w.path }, w.title === w.path ? w.path : `${w.title} — ${w.path}`));
    parts.push(el("select", {
      "data-kanban-workspace": "",
      "aria-label": "Workspace",
      class: `${prefix}-picker-select`,
      defaultValue: state.workspace ?? "",
    }, options));
  }
  if (typeof state.error === "string" && state.error !== "") parts.push(txt("span", { role: "status", class: `${prefix}-picker-error` }, state.error));
  return el("div", { "data-kanban-picker": "", class: `${prefix}-picker` }, parts);
}
