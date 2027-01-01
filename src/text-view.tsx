import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { describeError, logFailure } from "./app-log";
import { useFileChange } from "./file-watch";
import { detectEol, lineStart, toEol, type Eol } from "./text-doc";

const LINE_HEIGHT_PX = 20;

/** Save functions of the mounted text panes, keyed by file path; each resolves to whether the save succeeded. */
const textSavers = new Map<string, () => Promise<boolean>>();

/** Saves the open text pane of `path`; resolves to false when the save fails or no pane holds that file. */
export function saveTextFile(path: string): Promise<boolean> {
  return textSavers.get(path)?.() ?? Promise.resolve(false);
}

/**
 * Editable viewer of the `.txt`/`.log` file at the absolute `path`: shows it as plain text in a textarea, saves it
 * with its original line endings through the Save button, Ctrl+S while `active`, or `saveTextFile`, reports unsaved
 * edits through `onDirtyChange`,
 * scrolls to `jump` when set, reloads the file when it changes on disk while visible, or says so if there are unsaved
 * edits, opens the file in VS Code, and closes through `onClose`. Hidden panes stay mounted.
 */
export function TextView({
  path,
  title,
  visible,
  active,
  onMenu,
  onClose,
  maximized,
  onMaximize,
  jump,
  onDirtyChange,
}: Readonly<{
  path: string;
  title: string;
  visible: boolean;
  active: boolean;
  onMenu: (button: HTMLElement) => void;
  onClose: () => void;
  /** Whether this pane is shown alone instead of its split view. */
  maximized?: boolean;
  /** Toggles maximize of this pane; the maximize button is shown only when set. */
  onMaximize?: () => void;
  /** The 1-based line to select and scroll to; each new object triggers one jump. */
  jump?: { line: number };
  /** Called with whether the text differs from the last loaded or saved text. */
  onDirtyChange: (dirty: boolean) => void;
}>) {
  const [value, setValue] = useState("");
  const [saved, setSaved] = useState("");
  const [eol, setEol] = useState<Eol>("\n");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Whether the file changed on disk under unsaved edits. */
  const [conflict, setConflict] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const dirty = value !== saved;

  useEffect(() => {
    let current = true;
    setLoaded(false);
    invoke<string>("read_text", { path })
      .then((raw) => {
        if (!current) return;
        const text = toEol(raw, "\n");
        setEol(detectEol(raw));
        setSaved(text);
        setValue(text);
        setError(null);
        setLoaded(true);
      })
      .catch((reason: unknown) => {
        logFailure("read_text")(reason);
        if (current) setError(describeError(reason));
      });
    return () => {
      current = false;
    };
  }, [path]);

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty]);

  // A file rewritten on disk (e.g. by Claude Code) reloads while there are no unsaved edits; edits are never lost.
  const latest = useRef({ dirty, saved });
  latest.current = { dirty, saved };
  const reload = (): void => {
    invoke<string>("read_text", { path })
      .then((raw) => {
        const text = toEol(raw, "\n");
        // The same text is what this pane saved itself.
        const changed = text !== latest.current.saved;
        setConflict(changed && latest.current.dirty);
        if (!changed || latest.current.dirty) return;
        setEol(detectEol(raw));
        setSaved(text);
        setValue(text);
      })
      .catch(logFailure("read_text"));
  };
  useFileChange(path, visible && loaded, reload);
  // The edits were undone: there is nothing to keep any more.
  useEffect(() => {
    if (conflict && !dirty) reload();
  }, [conflict, dirty]);

  useEffect(() => {
    const area = areaRef.current;
    if (jump === undefined || !loaded || area === null) return;
    const offset = lineStart(value, jump.line);
    area.focus();
    area.setSelectionRange(offset, offset);
    area.scrollTop = (jump.line - 1) * LINE_HEIGHT_PX;
  }, [jump, loaded]);

  const save = (): Promise<boolean> => {
    if (!loaded) return Promise.resolve(false);
    const sent = value;
    return invoke("write_text", { path, text: toEol(sent, eol) })
      .then(() => {
        setSaved(sent);
        setConflict(false);
        setError(null);
        return true;
      })
      .catch((reason: unknown) => {
        logFailure("write_text")(reason);
        setError(describeError(reason));
        return false;
      });
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    const saveLatest = () => saveRef.current();
    textSavers.set(path, saveLatest);
    return () => {
      if (textSavers.get(path) === saveLatest) textSavers.delete(path);
    };
  }, [path]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.ctrlKey || event.shiftKey || event.altKey || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      void saveRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active]);

  const openInEditor = (): void => {
    invoke("open_in_editor", { path, line: 1, col: 1 }).catch((reason: unknown) => {
      logFailure("open_in_editor")(reason);
      setError(describeError(reason));
    });
  };

  const maximizeLabel = maximized ? "Back to split view" : "Maximize pane";
  const onButton = (target: EventTarget): boolean => target instanceof Element && target.closest("button") !== null;

  return (
    <div className="pane markdown-view text-view" style={{ display: visible ? undefined : "none" }}>
      <div
        className={active ? "pane-header active" : "pane-header"}
        onMouseDown={(event) => {
          if (!onButton(event.target)) {
            event.preventDefault();
          }
        }}
        onDoubleClick={(event) => {
          if (!onButton(event.target)) {
            onMaximize?.();
          }
        }}
      >
        <span className="pane-header-title" title={title}>
          {title}
          {dirty && (
            <span className="text-dirty" aria-label="Unsaved changes" title="Unsaved changes">
              ●
            </span>
          )}
        </span>
        <button type="button" className="ib pane-header-button pane-header-text" disabled={!loaded} onClick={() => void save()}>
          Save
        </button>
        <button type="button" className="ib pane-header-button pane-header-text" onClick={openInEditor}>
          Open in VS Code
        </button>
        {onMaximize !== undefined && (
          <button
            type="button"
            className="ib pane-header-button"
            aria-label={maximizeLabel}
            title={maximizeLabel}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onMaximize}
          >
            {maximized ? "❐" : "□"}
          </button>
        )}
        <button
          type="button"
          className="ib pane-header-button"
          aria-label="Pane options"
          title="Pane options"
          onClick={(event) => onMenu(event.currentTarget)}
        >
          …
        </button>
        <button
          type="button"
          className="ib pane-header-button"
          aria-label="Close viewer"
          title="Close viewer"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      {error !== null && <div className="pane-error">{error}</div>}
      {conflict && <div className="pane-error">This file changed on disk after you began to edit it: saving replaces those changes</div>}
      {loaded && (
        <textarea
          ref={areaRef}
          value={value}
          wrap="off"
          spellCheck={false}
          aria-label={title}
          onChange={(event) => setValue(event.target.value)}
        />
      )}
    </div>
  );
}
