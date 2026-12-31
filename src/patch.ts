/** A file git does not track yet; `text` is null for one too long or that is not text. */
export interface NewFile {
  path: string;
  text: string | null;
}

export interface PatchLine {
  kind: " " | "+" | "-";
  /** Its number in the file as it is now; in the old one for a removed line. */
  number: number;
  text: string;
}

export interface FileChange {
  path: string;
  /** Its path before a rename. */
  from: string | null;
  status: "modified" | "added" | "deleted" | "renamed";
  added: number;
  removed: number;
  /** The groups of changed lines with the lines around them; none for a binary file. */
  hunks: PatchLine[][];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** A path of a patch header: git ends it with a tab when it has spaces, and quotes it when it has stranger characters. */
function headerPath(text: string, prefix: string): string {
  const path = text.replace(/\t$/, "").replace(/^"(.*)"$/, "$1");
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Reads the output of `git diff`, with `a/` and `b/` before the paths. */
export function parsePatch(patch: string): FileChange[] {
  const files: FileChange[] = [];
  const lines = patch.split("\n");
  let file: FileChange | undefined;
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at];
    if (line.startsWith("diff --git ")) {
      // Both paths are the same but in a rename, which names them again below.
      const paths = line.slice("diff --git ".length);
      file = { path: headerPath(paths.slice((paths.length + 1) / 2), "b/"), from: null, status: "modified", added: 0, removed: 0, hunks: [] };
      files.push(file);
      continue;
    }
    if (file === undefined) continue;
    const hunk = HUNK.exec(line);
    if (hunk !== null) {
      let [old, oldLeft, now, nowLeft] = [Number(hunk[1]), Number(hunk[2] ?? 1), Number(hunk[3]), Number(hunk[4] ?? 1)];
      const rows: PatchLine[] = [];
      // By count, as a removed line can look like a header.
      while ((oldLeft > 0 || nowLeft > 0) && at + 1 < lines.length) {
        at++;
        const kind = lines[at].charAt(0);
        const text = lines[at].slice(1);
        if (kind === "+") {
          rows.push({ kind, number: now++, text });
          nowLeft--;
          file.added++;
        } else if (kind === "-") {
          rows.push({ kind, number: old++, text });
          oldLeft--;
          file.removed++;
        } else if (kind !== "\\") {
          rows.push({ kind: " ", number: now++, text });
          old++;
          oldLeft--;
          nowLeft--;
        }
      }
      file.hunks.push(rows);
    } else if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.from = headerPath(line.slice("rename from ".length), "");
    } else if (line.startsWith("rename to ")) file.path = headerPath(line.slice("rename to ".length), "");
    else if (line.startsWith("+++ ") && line !== "+++ /dev/null") file.path = headerPath(line.slice(4), "b/");
    else if (line.startsWith("--- ") && line !== "--- /dev/null" && file.status === "deleted") file.path = headerPath(line.slice(4), "a/");
  }
  return files;
}

/** A file git does not track, as a change that adds all of it. */
export function addedFile({ path, text }: NewFile): FileChange {
  const lines = text === null || text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const rows = lines.map((line, index): PatchLine => ({ kind: "+", number: index + 1, text: line }));
  return { path, from: null, status: "added", added: rows.length, removed: 0, hunks: rows.length === 0 ? [] : [rows] };
}
