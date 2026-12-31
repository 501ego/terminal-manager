const ESC = 0x1b;
const BEL = 0x07;
const CSI_INTRODUCER = 0x5b;
const OSC_INTRODUCER = 0x5d;
const STRING_TERMINATOR = 0x5c;

function csiEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) return index + 1;
  }
  return text.length;
}

function oscEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === BEL) return index + 1;
    if (code === ESC && text.charCodeAt(index + 1) === STRING_TERMINATOR) return index + 2;
  }
  return text.length;
}

function escapeEnd(text: string, start: number): number {
  const kind = text.charCodeAt(start + 1);
  if (kind === CSI_INTRODUCER) return csiEnd(text, start + 2);
  if (kind === OSC_INTRODUCER) return oscEnd(text, start + 2);
  return start + 2;
}

/**
 * Returns true when `text` contains at least one printable character outside escape sequences
 * (CSI, OSC, two-char ESC), C0/C1 controls, space and DEL.
 */
export function hasPrintableOutput(text: string): boolean {
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === ESC) {
      index = escapeEnd(text, index);
    } else if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      index++;
    } else {
      return true;
    }
  }
  return false;
}
