/**
 * The question a panel is removed through on the main window (design skill
 * `components/panel/Panel.prompt.md`, "Removing a panel"), as a pure step
 * every door takes: a drop on the remove zone or ⌫ on a chevron asks; only
 * Remove in that question removes, once; Cancel, Escape, a press outside it
 * or the window losing focus closes it. The window's own store
 * (`./panelRemoveQuestion.ts`) runs each step and the removal it answers.
 */

export type RemovablePanel = { id: string; title: string; maker: string | null; sharedData?: true };

export type RemoveRefusal = { kind: "building"; taskKey: string | null } | { kind: "failed" };

export type RemoveState =
  | { kind: "idle" }
  | { kind: "asking"; panel: RemovablePanel }
  | { kind: "removing"; panel: RemovablePanel }
  | { kind: "refused"; panel: RemovablePanel; refusal: RemoveRefusal };

export type RemoveInput =
  /** Let go over the remove zone, or ⌫ / Delete on its chevron. */
  | { kind: "ask"; panel: RemovablePanel }
  /** Remove pressed in the question: a click, or Enter or Space on it. */
  | { kind: "remove" }
  /** Cancel, OK, Escape, a press outside the question, or the window losing focus. */
  | { kind: "close" }
  | { kind: "removed" }
  | { kind: "refused"; refusal: RemoveRefusal };

export const IDLE: RemoveState = { kind: "idle" };

/** The next state, and the panel to remove now, if this step removes one. */
export function stepRemove(
  state: RemoveState,
  input: RemoveInput,
): { state: RemoveState; remove: RemovablePanel | null } {
  const stay = { state, remove: null };
  switch (input.kind) {
    case "ask":
      // A removal running keeps its question; any other state asks anew.
      return state.kind === "removing"
        ? stay
        : { state: { kind: "asking", panel: input.panel }, remove: null };
    case "remove":
      return state.kind === "asking"
        ? { state: { kind: "removing", panel: state.panel }, remove: state.panel }
        : stay;
    case "close":
      return state.kind === "removing" ? stay : { state: IDLE, remove: null };
    case "removed":
      return state.kind === "removing" ? { state: IDLE, remove: null } : stay;
    case "refused":
      return state.kind === "removing"
        ? { state: { kind: "refused", panel: state.panel, refusal: input.refusal }, remove: null }
        : stay;
  }
}
