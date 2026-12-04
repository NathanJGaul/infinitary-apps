import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusWithRing } from "../design/focus";
import { type Box, promptRemoveZone } from "./panelDrag";
import type { RemovablePanel } from "./panelRemoveFlow";
import { mainRemoveFlow, useRemoveFlow } from "./panelRemoveQuestion";
import { RemoveQuestion, removeQuestionWords, removeRefusalWords } from "./RemoveQuestion";

/**
 * The main window's remove question (design skill
 * `components/panel/Panel.prompt.md`, "Removing a panel"): a quiet bar in
 * the remove zone's place above the message box, asked by a drop on the
 * zone or ⌫ on a chevron. Cancel has focus, so Enter never removes; only
 * Remove removes (`./panelRemoveFlow.ts`). Cancel, Escape, a press outside
 * it or the window losing focus closes it.
 */

/** Where focus goes once the question ends: the panel's own chevron, or after a removal the next one on its rail. */
let askedFrom: { id: string; next: string[] } | null = null;

const chevronOf = (id: string) =>
  document.querySelector<HTMLButtonElement>(
    `[data-side-panel="${CSS.escape(id)}"] header [data-side-panel-chevron]`,
  );

/** Asks whether to remove a panel on the rails, keeping where focus returns to. */
export function askToRemovePanel(panel: RemovablePanel): void {
  const section = document.querySelector<HTMLElement>(
    `[data-side-panel="${CSS.escape(panel.id)}"]`,
  );
  const rail = section?.closest<HTMLElement>("[data-rail]");
  const shown = rail
    ? [...rail.querySelectorAll<HTMLElement>(":scope > [data-side-panel]:not([hidden])")].map(
        (node) => node.getAttribute("data-side-panel") ?? "",
      )
    : [];
  const at = shown.indexOf(panel.id);
  askedFrom = {
    id: panel.id,
    next: at < 0 ? [] : [...shown.slice(at + 1), ...shown.slice(0, at).reverse()],
  };
  mainRemoveFlow.dispatch({ kind: "ask", panel });
}

/** A press outside the question, or the window's blur, closed it: focus stays where that put it. */
let closedFromOutside = false;

function focusAfter(removed: boolean): void {
  const from = askedFrom;
  askedFrom = null;
  if (closedFromOutside) {
    closedFromOutside = false;
    return;
  }
  const candidates = from ? (removed ? from.next : [from.id]) : [];
  for (const id of candidates) {
    const chevron = chevronOf(id);
    if (chevron) {
      focusWithRing(chevron);
      return;
    }
  }
  document.querySelector<HTMLTextAreaElement>('[name="task-prompt"]')?.focus();
}

function useZoneBox(open: boolean): Box | null {
  const [box, setBox] = useState<Box | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const read = () => setBox(promptRemoveZone());
    read();
    window.addEventListener("resize", read);
    return () => window.removeEventListener("resize", read);
  }, [open]);
  return open ? box : null;
}

export function PanelRemoveBar() {
  const state = useRemoveFlow(mainRemoveFlow);
  const open = state.kind !== "idle";
  const box = useZoneBox(open);
  const bar = useRef<HTMLElement>(null);
  const previous = useRef(state);
  // Before the frame the window's lost-focus guard acts in.
  useLayoutEffect(() => {
    const was = previous.current;
    previous.current = state;
    if (was.kind === "idle" || state.kind !== "idle") return;
    // Removing goes to idle only once the core removed the panel.
    focusAfter(was.kind === "removing");
  }, [state]);
  useEffect(() => {
    if (!open) return;
    const closeFromOutside = () => {
      closedFromOutside = mainRemoveFlow.get().kind !== "removing";
      mainRemoveFlow.dispatch({ kind: "close" });
    };
    const outside = (press: PointerEvent) => {
      if (!bar.current?.contains(press.target as Node)) closeFromOutside();
    };
    const blur = closeFromOutside;
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", blur);
    };
  }, [open]);
  if (state.kind === "idle" || !box) return null;
  const words =
    state.kind === "refused" ? removeRefusalWords(state) : removeQuestionWords(state.panel);
  return (
    <section
      ref={bar}
      data-panel-remove-question={state.panel.id}
      aria-label={words}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        mainRemoveFlow.dispatch({ kind: "close" });
      }}
      style={{
        position: "fixed",
        left: box.left,
        top: box.top,
        width: box.right - box.left,
        height: box.bottom - box.top,
        zIndex: 998,
        boxSizing: "border-box",
        display: "flex",
        alignItems: "center",
        gap: "var(--space-3)",
        padding: "0 var(--space-2) 0 var(--space-4)",
        background: "var(--bg-2)",
        border: "1px solid var(--line-1)",
        borderRadius: "var(--radius-l)",
        boxShadow: "var(--shadow-2)",
      }}
    >
      <RemoveQuestion state={state} flow={mainRemoveFlow} />
    </section>
  );
}
