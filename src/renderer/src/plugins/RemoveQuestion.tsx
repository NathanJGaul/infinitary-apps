import * as m from "@shared/i18n/messages.generated";
import { KeyedText } from "../cards/TaskKey";
import { Button } from "../design";
import type { RemovablePanel, RemoveState } from "./panelRemoveFlow";
import type { RemoveFlow } from "./panelRemoveQuestion";

/**
 * The one remove question every door shows (design skill
 * `components/panel/Panel.prompt.md`, "Removing a panel"): its sentence,
 * Cancel focused beside Remove, or the refusal with OK. The main window
 * draws it in the remove zone's place (`PanelRemoveBar`), a Settings →
 * Panels row in its own place (`settings/PanelsTab.tsx`).
 */

/** Lucide trash-2's paths, for the React icon and the drag's own drawing (`panelDrag.ts`). */
export const TRASH_PATHS: readonly string[] = [
  "M3 6h18",
  "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6",
  "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2",
  "M10 11v6",
  "M14 11v6",
];

export function TrashIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {TRASH_PATHS.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

export function removeQuestionWords(panel: RemovablePanel): string {
  if (panel.sharedData) {
    return panel.maker
      ? m.panelRemoveQuestionAddedShared({ title: panel.title, maker: panel.maker })
      : m.panelRemoveQuestionShared({ title: panel.title });
  }
  return panel.maker
    ? m.panelRemoveQuestionAdded({ title: panel.title, maker: panel.maker })
    : m.panelRemoveQuestion({ title: panel.title });
}

export function removeRefusalWords(state: Extract<RemoveState, { kind: "refused" }>): string {
  const { panel, refusal } = state;
  if (refusal.kind === "failed") return m.panelRemoveFailed({ title: panel.title });
  return refusal.taskKey
    ? m.panelRemoveBuilding({ title: panel.title, task: refusal.taskKey })
    : m.panelRemoveBuildingCrew({ title: panel.title });
}

export function RemoveQuestion({
  state,
  flow,
  wrap = false,
}: {
  state: Exclude<RemoveState, { kind: "idle" }>;
  flow: RemoveFlow;
  wrap?: boolean;
}) {
  const refused = state.kind === "refused";
  const words = refused ? removeRefusalWords(state) : removeQuestionWords(state.panel);
  const close = () => flow.dispatch({ kind: "close" });
  return (
    <>
      <span
        data-remove-words=""
        title={words}
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: "var(--text-sm)",
          color: refused ? "var(--fg-2)" : "var(--fg-1)",
          ...(wrap
            ? { overflowWrap: "anywhere" }
            : { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }),
        }}
      >
        {refused ? <KeyedText text={words} /> : words}
      </span>
      <span style={{ display: "flex", gap: "var(--space-2)", flexShrink: 0 }}>
        {refused ? (
          <Button variant="secondary" size="sm" autoFocus onClick={close}>
            {m.panelRemoveOk()}
          </Button>
        ) : (
          <>
            <Button
              variant="secondary"
              size="sm"
              autoFocus
              disabled={state.kind === "removing"}
              onClick={close}
            >
              {m.panelRemoveCancel()}
            </Button>
            <Button
              variant="danger"
              size="sm"
              pending={state.kind === "removing"}
              pendingLabel={m.panelRemoving()}
              onClick={() => flow.dispatch({ kind: "remove" })}
            >
              {m.panelRemoveConfirm()}
            </Button>
          </>
        )}
      </span>
    </>
  );
}
