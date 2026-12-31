import type { GitChanges } from "./git-changes";

export const VIEW_CHANGES = "View changes (Ctrl+Shift+G)";

/** The count of what git sees changed, which opens the changes panel. */
export function ChangesButton({ changes, title, onClick }: Readonly<{ changes: GitChanges; title?: string; onClick: () => void }>) {
  return (
    <button type="button" className="changes-button" title={title} data-tip={VIEW_CHANGES} onClick={onClick}>
      ± {changes.files}
      {changes.added > 0 && <i>+{changes.added}</i>}
      {changes.removed > 0 && <b>−{changes.removed}</b>}
    </button>
  );
}
