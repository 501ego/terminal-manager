// Every control character (C0, DEL and C1) except tab and line breaks.
const PASTED_CONTROL = /[^\P{Cc}\t\r\n]/gu;

/**
 * Returns the clipboard `text` without control characters, except tab and line breaks: a shell takes them as keys,
 * so a copied line could edit or run something other than what it shows, or end a bracketed paste early.
 */
export function pasteText(text: string): string {
  return text.replace(PASTED_CONTROL, "");
}
