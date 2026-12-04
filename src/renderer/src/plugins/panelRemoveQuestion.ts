import type { PanelRemoveAnswer } from "@shared/personal/panelRemoval";
import { useSyncExternalStore } from "react";
import {
  IDLE,
  type RemovablePanel,
  type RemoveInput,
  type RemoveRefusal,
  type RemoveState,
  stepRemove,
} from "./panelRemoveFlow";

/**
 * One remove question's store: every step goes through `stepRemove`, and a
 * step that removes calls the core's one removal (`inf:plugins:remove`)
 * and steps again with its answer. The main window keeps one
 * (`mainRemoveFlow`); each Settings → Panels list keeps its own.
 */
export type RemoveFlow = {
  get: () => RemoveState;
  subscribe: (listener: () => void) => () => void;
  dispatch: (input: RemoveInput) => void;
};

export type RemoveCall = (id: string) => Promise<PanelRemoveAnswer>;

/** What the core's answer means for the question. */
export function settledBy(answer: PanelRemoveAnswer): RemoveInput {
  if (answer.removed) return { kind: "removed" };
  const refusal: RemoveRefusal =
    answer.why === "building"
      ? { kind: "building", taskKey: answer.task.key ?? null }
      : { kind: "failed" };
  return { kind: "refused", refusal };
}

/**
 * A question's store. It goes from removing to idle only when the core
 * answered that the panel is gone (`stepRemove`), which is how a view
 * hears a removal to move focus after it.
 */
export function createRemoveFlow(remove: RemoveCall): RemoveFlow {
  let state: RemoveState = IDLE;
  const listeners = new Set<() => void>();
  const dispatch = (input: RemoveInput) => {
    const step = stepRemove(state, input);
    if (step.state !== state) {
      state = step.state;
      for (const listener of listeners) listener();
    }
    const removing = step.remove;
    if (!removing) return;
    remove(removing.id).then(
      (answer) => dispatch(settledBy(answer)),
      () => dispatch({ kind: "refused", refusal: { kind: "failed" } }),
    );
  };
  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch,
  };
}

export function useRemoveFlow(flow: RemoveFlow): RemoveState {
  return useSyncExternalStore(flow.subscribe, flow.get, flow.get);
}

/**
 * The main window's question: asked from the remove zone or ⌫ on a
 * chevron, answered in the bar above the message box (`PanelRemoveBar`).
 */
export const mainRemoveFlow: RemoveFlow = createRemoveFlow((id) =>
  window.infinitary.plugins.personal.remove(id),
);

export function removablePanel(panel: {
  id: string;
  title: string;
  removal?: { maker: string | null; sharedData?: true };
}): RemovablePanel | null {
  return panel.removal ? { id: panel.id, title: panel.title, ...panel.removal } : null;
}
