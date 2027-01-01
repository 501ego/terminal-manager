import { memo, useCallback, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { copyText } from "./clipboard";
import { useGitDiff } from "./git-changes";
import { Icon } from "./icons";
import { addedFile, parsePatch, type FileChange } from "./patch";
import { logFailure } from "./app-log";

/** A file with more changed lines than this starts closed. */
const MAX_OPEN_LINES = 400;
const STATUS = { modified: "", added: "new", deleted: "deleted", renamed: "renamed" } as const;

const FileCard = memo(function FileCard({
  file,
  root,
  onAttach,
}: Readonly<{ file: FileChange; root: string; onAttach: (path: string) => void }>) {
  const [open, setOpen] = useState(file.added + file.removed <= MAX_OPEN_LINES);
  const at = file.path.lastIndexOf("/") + 1;
  const full = `${root}/${file.path}`;
  const edit = (line: number): void => {
    invoke("open_in_editor", { path: full, line, col: 1 }).catch(logFailure("open_in_editor"));
  };
  return (
    <section className="review-file">
      <header>
        <button type="button" className="review-name" aria-expanded={open} title={file.from === null ? file.path : `${file.from} → ${file.path}`} onClick={() => setOpen(!open)}>
          <svg className={open ? "chevron" : "chevron closed"} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M3 4.5 6 7.5 9 4.5" />
          </svg>
          <span className="review-path">
            <b>{file.path.slice(at)}</b> {file.path.slice(0, at)}
          </span>
        </button>
        {file.status !== "modified" && <span className={`review-status ${file.status}`}>{STATUS[file.status]}</span>}
        <span className="review-counts">
          <i>+{file.added}</i> <b>−{file.removed}</b>
        </span>
        <button type="button" className="ib ib-24" title="Type its path in the terminal, for Claude" aria-label="Type its path in the terminal" onClick={() => onAttach(full)}>
          <Icon name="attach" size={14} />
        </button>
        <button type="button" className="ib ib-24" title="Copy path" aria-label="Copy path" onClick={() => copyText(file.path).catch(logFailure("copy_path"))}>
          <Icon name="copy" size={14} />
        </button>
        {file.status !== "deleted" && (
          <button type="button" className="ib ib-24" title="Open in VS Code" aria-label="Open in VS Code" onClick={() => edit(file.hunks[0]?.[0]?.number ?? 1)}>
            <Icon name="open" size={14} />
          </button>
        )}
      </header>
      {open && file.hunks.length === 0 && <p>{file.status === "renamed" ? `Renamed from ${file.from}` : "No text to show"}</p>}
      {open && file.hunks.length > 0 && (
        <div className="review-lines">
          {file.hunks.map((lines, index) => (
            <div key={index} className="review-hunk">
              {lines.map((line, position) => (
                <div key={position} className={line.kind === "+" ? "added" : line.kind === "-" ? "removed" : undefined}>
                  <span className="review-number" title={line.kind === "-" ? undefined : "Open this line in VS Code"} onClick={line.kind === "-" ? undefined : () => edit(line.number)}>
                    {line.number}
                  </span>
                  <code>{line.text || " "}</code>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
});

/**
 * What the repository of `cwd` changed since its last commit, file by file; read again as `moment` changes and while
 * it is open. `onAttach` receives the full path of a file to name in the terminal.
 */
export function ReviewPanel({
  cwd,
  branch,
  moment,
  wide,
  onWide,
  onAttach,
  onClose,
}: Readonly<{
  cwd: string | null;
  branch: string | null;
  moment: string;
  wide: boolean;
  onWide: () => void;
  onAttach: (path: string) => void;
  onClose: () => void;
}>) {
  const diff = useGitDiff(branch === null ? null : cwd, moment);
  const files = useMemo(() => (diff === null ? [] : [...parsePatch(diff.patch), ...diff.newFiles.map(addedFile)]), [diff]);
  // Always the same function, so that the cards, which can hold thousands of lines, are not drawn again with the app.
  const latestAttach = useRef(onAttach);
  latestAttach.current = onAttach;
  const attach = useCallback((path: string): void => latestAttach.current(path), []);
  const sum = (field: "added" | "removed"): number => files.reduce((total, file) => total + file[field], 0);
  const empty =
    branch === null
      ? ["Not a git repository", "Go to the folder of one to see what changes in it."]
      : diff === null
        ? ["Reading changes…", ""]
        : ["No changes", "What you or Claude change since the last commit shows here."];
  return (
    <aside className="review" aria-label="Changes">
      <header className="review-head">
        <h2>Changes</h2>
        {branch !== null && (
          <span className="review-branch">
            <Icon name="branch" size={13} />
            <span>{branch}</span>
          </span>
        )}
        {files.length > 0 && (
          <span className="review-counts">
            {files.length} {files.length === 1 ? "file" : "files"} <i>+{sum("added")}</i> <b>−{sum("removed")}</b>
          </span>
        )}
        <span className="review-space" />
        <button type="button" className="ib ib-24" aria-pressed={wide} title={wide ? "Back beside the terminal" : "Use the whole window"} aria-label="Use the whole window" onClick={onWide}>
          <Icon name="maximize" />
        </button>
        <button type="button" className="ib ib-24" title="Close (Ctrl+Shift+G)" aria-label="Close" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>
      {files.length === 0 ? (
        <div className="review-empty">
          <span>±</span>
          <b>{empty[0]}</b>
          {empty[1]}
        </div>
      ) : (
        <div className="review-files">
          {files.map((file) => (
            <FileCard key={file.path} file={file} root={diff?.root ?? ""} onAttach={attach} />
          ))}
          {diff?.truncated === true && <p className="review-more">There are more files: the changes are too long to show them all.</p>}
        </div>
      )}
    </aside>
  );
}
