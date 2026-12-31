import { expect, test } from "vitest";
import { osc52Text } from "./osc52";
import { pasteText } from "./paste-text";

test("pasteText drops control characters but keeps tabs, line breaks and accents", () => {
  expect(pasteText("a\x1b[201~\tñ\r\n\x03é\x7f")).toBe("a[201~\tñ\r\né");
});

test("osc52Text decodes UTF-8 writes and refuses reads and bad payloads", () => {
  expect(osc52Text("c;w7HDqQ==")).toBe("ñé");
  for (const bad of ["c;?", "c;", "w7HDqQ==", "c;%%%", "c;/w=="]) expect(osc52Text(bad)).toBeNull();
});
