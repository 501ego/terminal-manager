import { useId, type KeyboardEvent } from "react";
import { keepFocus, useFocusBack } from "./focus-back";

/**
 * Generic confirm modal (window close, multi-line paste, unsaved text) showing `message`:
 * Cancel (focused, also Esc) calls `onCancel`, the `confirmLabel` button calls `onConfirm`, and an optional
 * `saveLabel` button, shown last, calls `onSave`.
 */
export function CloseDialog({
  message,
  confirmLabel,
  onCancel,
  onConfirm,
  saveLabel,
  onSave,
}: Readonly<{
  message: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
  saveLabel?: string;
  onSave?: () => void;
}>) {
  const question = useId();
  useFocusBack();
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      onCancel();
    }
  };

  return (
    <div className="close-dialog" onMouseDown={keepFocus}>
      <div className="close-dialog-panel" role="dialog" aria-modal="true" aria-labelledby={question} onKeyDown={onKeyDown}>
        <p id={question}>{message}</p>
        <div>
          <button type="button" autoFocus onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="close-dialog-confirm" onClick={onConfirm}>
            {confirmLabel}
          </button>
          {saveLabel !== undefined && onSave !== undefined && (
            <button type="button" onClick={onSave}>
              {saveLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
