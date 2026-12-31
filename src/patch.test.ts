import { expect, test } from "vitest";
import { addedFile, parsePatch } from "./patch";

const PATCH = `diff --git a/src/a b.ts b/src/a b.ts
index 1..2 100644
--- a/src/a b.ts\t
+++ b/src/a b.ts\t
@@ -1,3 +1,3 @@ function
 one
--- two
+++ two
 three
@@ -10 +10,2 @@
 ten
+eleven
\\ No newline at end of file
diff --git a/old.txt b/new.txt
similarity index 100%
rename from old.txt
rename to new.txt
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/x.png b/x.png
new file mode 100644
Binary files /dev/null and b/x.png differ
`;

test("reads changed, renamed, deleted and binary files", () => {
  const files = parsePatch(PATCH);
  expect(files.map(({ path, from, status, added, removed }) => [path, from, status, added, removed])).toEqual([
    ["src/a b.ts", null, "modified", 2, 1],
    ["new.txt", "old.txt", "renamed", 0, 0],
    ["gone.txt", null, "deleted", 0, 1],
    ["x.png", null, "added", 0, 0],
  ]);
  expect(files[0].hunks).toEqual([
    [
      { kind: " ", number: 1, text: "one" },
      { kind: "-", number: 2, text: "-- two" },
      { kind: "+", number: 2, text: "++ two" },
      { kind: " ", number: 3, text: "three" },
    ],
    [
      { kind: " ", number: 10, text: "ten" },
      { kind: "+", number: 11, text: "eleven" },
    ],
  ]);
});

test("shows a file git does not track as added", () => {
  expect(addedFile({ path: "n", text: "a\nb\n" })).toMatchObject({ status: "added", added: 2, hunks: [[{ number: 1 }, { number: 2 }]] });
  expect(addedFile({ path: "n", text: null }).hunks).toEqual([]);
});
