import type { Terminal } from "@xterm/xterm";

/** The `keyCode` of a keydown that the input method took. */
const IME_KEY_CODE = 229;

/**
 * Sends what the input method commits (accents typed with a dead key, for one) to `term` in place of xterm.js, for
 * WebKitGTK. There a commit can end the composition twice, the second time with no start, and the textarea turns typed
 * spaces into no-break ones, so xterm.js fails to tell the new character from the text before it and sends again all
 * that its hidden textarea gathered since the last Enter. Call it after `term.open`.
 */
export function sendCommittedText(term: Terminal): { dispose: () => void } {
  const { element, textarea } = term;
  if (element === undefined || textarea === undefined) return { dispose: () => undefined };
  let imeKey = false;

  // xterm.js would compare the textarea before and after this key and send the difference.
  const onKeyDown = (event: KeyboardEvent): void => {
    imeKey = event.keyCode === IME_KEY_CODE;
    if (imeKey) event.stopPropagation();
  };
  // Text committed without a composition.
  const onInput = (event: Event): void => {
    if (!imeKey || !(event instanceof InputEvent) || event.inputType !== "insertText" || !event.data) return;
    event.stopPropagation();
    textarea.value = "";
    term.input(event.data);
  };
  // xterm.js still gets the event, to hide its preview, but finds nothing to send in the emptied textarea.
  const onCompositionEnd = (event: CompositionEvent): void => {
    textarea.value = "";
    if (event.data) term.input(event.data);
  };

  // Captured on the parent of the textarea, so these run before the listeners of xterm.js.
  element.addEventListener("keydown", onKeyDown, true);
  element.addEventListener("input", onInput, true);
  element.addEventListener("compositionend", onCompositionEnd, true);
  return {
    dispose: () => {
      element.removeEventListener("keydown", onKeyDown, true);
      element.removeEventListener("input", onInput, true);
      element.removeEventListener("compositionend", onCompositionEnd, true);
    },
  };
}
