import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { describeError, logFailure } from "./terminal-view";
import { useFileChange } from "./file-watch";

const SANITIZE_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: [
    "style",
    "form",
    "input",
    "button",
    "textarea",
    "select",
    "img",
    "video",
    "audio",
    "source",
    "picture",
    "track",
  ],
  FORBID_ATTR: ["style", "src", "srcset", "poster", "background", "autoplay"],
  // Only absolute web links keep their href; javascript:, file:, data: and relative links lose it.
  ALLOWED_URI_REGEXP: /^https?:\/\//i,
};

function isOnLink(event: MouseEvent<HTMLDivElement>): boolean {
  return event.target instanceof Element && event.target.closest("a") !== null;
}

/** Hides the browser context menu on links, so it cannot offer to open them in a new window. */
function onLinkContextMenu(event: MouseEvent<HTMLDivElement>): void {
  if (isOnLink(event)) event.preventDefault();
}

/**
 * Cancels the browser's own handling of non-left buttons on links: WebView2 opened a link on Ctrl+right-click
 * outside `open_url`. The left button is left alone so text selection keeps working.
 */
function onLinkButton(event: MouseEvent<HTMLDivElement>): void {
  if (event.button !== 0 && isOnLink(event)) event.preventDefault();
}

/** Never lets a click navigate the viewer; Ctrl+click opens a kept (http/https) link in the browser. */
function onLinkClick(event: MouseEvent<HTMLDivElement>): void {
  const link = event.target instanceof Element ? event.target.closest("a") : null;
  if (link === null) return;
  event.preventDefault();
  const href = link.getAttribute("href");
  if (event.ctrlKey && event.button === 0 && href !== null) {
    invoke("open_url", { url: href }).catch(logFailure("open_url"));
  }
}

/**
 * Read-only viewer of the markdown file at the absolute `path`: renders it as sanitized HTML (no scripts,
 * handlers, styles, forms or images; only http/https links, opened in the browser with Ctrl+click), toggles the raw
 * source, reloads it when the file changes on disk while the pane is visible, opens the file in VS Code, and
 * closes through `onClose`. Hidden panes stay mounted.
 */
export function MarkdownView({
  path,
  title,
  visible,
  active,
  onMenu,
  onClose,
  maximized,
  onMaximize,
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
}>) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  // Bumped when the file changes on disk (e.g. Claude Code rewrote it), which reloads it.
  const [revision, setRevision] = useState(0);
  useFileChange(path, visible, () => setRevision((count) => count + 1));

  useEffect(() => {
    invoke<string>("read_markdown", { path })
      .then((loaded) => {
        setText(loaded);
        setError(null);
      })
      .catch((reason: unknown) => {
        logFailure("read_markdown")(reason);
        setError(describeError(reason));
      });
  }, [path, revision]);

  const html = useMemo(
    () => (text === null ? "" : DOMPurify.sanitize(marked.parse(text, { async: false }), SANITIZE_CONFIG)),
    [text],
  );

  const openInEditor = (): void => {
    invoke("open_in_editor", { path, line: 1, col: 1 }).catch(logFailure("open_in_editor"));
  };

  let body: ReactNode;
  if (error !== null) {
    body = <div className="pane-error">{error}</div>;
  } else if (showSource) {
    body = <pre className="markdown-source">{text}</pre>;
  } else {
    body = (
      <div
        className="markdown-body"
        onClick={onLinkClick}
        onAuxClick={onLinkClick}
        onContextMenu={onLinkContextMenu}
        onMouseDown={onLinkButton}
        onMouseUp={onLinkButton}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  const maximizeLabel = maximized ? "Back to split view" : "Maximize pane";
  const onButton = (target: EventTarget): boolean => target instanceof Element && target.closest("button") !== null;

  return (
    <div className="pane markdown-view" style={{ display: visible ? undefined : "none" }}>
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
        </span>
        <button
          type="button"
          className="ib pane-header-button pane-header-text"
          aria-pressed={showSource}
          onClick={() => setShowSource((current) => !current)}
        >
          Source
        </button>
        <button type="button" className="ib pane-header-button pane-header-text" onClick={openInEditor}>
          Open in editor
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
      <div className="markdown-content">{body}</div>
    </div>
  );
}
