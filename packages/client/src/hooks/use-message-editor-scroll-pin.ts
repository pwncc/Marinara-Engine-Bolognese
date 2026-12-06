// ──────────────────────────────────────────────
// Keep the transcript still while a caret is dragged in a message editor
// ──────────────────────────────────────────────
// On a phone, holding a finger in the edit box (or dragging the cursor handle) brings up the
// magnifier, and moving it past the box's edge should scroll the text in the box. The browser
// reveals the dragged point in every scrolling ancestor as well, and the editor sits right under
// the transcript's top inset, so the transcript scrolled instead and carried the box away.
//
// From a touch that starts inside an editor with its own scrolling until the next touch elsewhere,
// the transcript's position is put back whenever it moves. A short editor (nothing to scroll) is
// left alone, so a swipe on it still moves the transcript. While the on-screen keyboard opens or
// closes the hold pauses, because the chat lines the editor up again then, and it takes the new
// position once that has settled. The cursor handle is the browser's own control and sends the
// page no touch, so the hold has to outlive the tap that placed the cursor.
//
// ponytail: reasoned from how the browser reveals a dragged selection and checked with scripted
// touches in a phone-sized window, not on a real phone. If the whole app still moves, the page
// itself is being panned and the hold has to move up to the window.
import { useEffect } from "react";

const EDITOR = "textarea[data-chat-message-editor]";
const KEYBOARD_SETTLE_MS = 400;

export function useMessageEditorScrollPin() {
  useEffect(() => {
    let pinned: { scroller: HTMLElement; top: number | null } | null = null;
    let settle = 0;
    const onTouchStart = (event: TouchEvent) => {
      const editor = event.target instanceof Element ? event.target.closest<HTMLTextAreaElement>(EDITOR) : null;
      const scroller = editor?.closest<HTMLElement>("[data-chat-scroll]") ?? null;
      window.clearTimeout(settle);
      pinned =
        editor && scroller && editor.scrollHeight > editor.clientHeight + 1
          ? { scroller, top: scroller.scrollTop }
          : null;
    };
    const onScroll = (event: Event) => {
      if (!pinned || pinned.top === null || event.target !== pinned.scroller) return;
      if (!document.activeElement?.matches(EDITOR)) return;
      if (pinned.scroller.scrollTop !== pinned.top) pinned.scroller.scrollTop = pinned.top;
    };
    const onFocusOut = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.matches(EDITOR)) pinned = null;
    };
    const onViewportResize = () => {
      const held = pinned;
      if (!held) return;
      held.top = null;
      window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        if (pinned === held) held.top = held.scroller.scrollTop;
      }, KEYBOARD_SETTLE_MS);
    };
    document.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
    // Scroll events do not bubble; capturing on the document sees the transcript's.
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("focusout", onFocusOut);
    window.visualViewport?.addEventListener("resize", onViewportResize);
    return () => {
      window.clearTimeout(settle);
      document.removeEventListener("touchstart", onTouchStart, { capture: true });
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("focusout", onFocusOut);
      window.visualViewport?.removeEventListener("resize", onViewportResize);
    };
  }, []);
}
