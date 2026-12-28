/**
 * Text of an OSC 52 clipboard write, given the payload after `52;` (`<selection>;<base64>`).
 * Returns null for clipboard reads (`?`), empty or malformed payloads, and base64 that is not UTF-8.
 */
export function osc52Text(data: string): string | null {
  const separator = data.indexOf(";");
  const encoded = separator < 0 ? "" : data.slice(separator + 1);
  if (encoded === "" || encoded === "?") return null;
  try {
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
