import { useId, useState, type KeyboardEvent } from "react";
import { keepFocus, useFocusBack } from "./focus-back";

/**
 * Modal asking for one line of text: `message` above an input showing `placeholder`. Enter or the
 * `confirmLabel` button submits when `validate` returns null, otherwise its message is shown under the input;
 * Cancel (also Esc) calls `onCancel`.
 */
export function PromptDialog({
  message,
  placeholder,
  confirmLabel,
  validate,
  onSubmit,
  onCancel,
}: Readonly<{
  message: string;
  placeholder: string;
  confirmLabel: string;
  validate: (value: string) => string | null;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}>) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const question = useId();
  useFocusBack();

  const submit = (): void => {
    const trimmed = value.trim();
    const problem = validate(trimmed);
    if (problem !== null) {
      setError(problem);
      return;
    }
    onSubmit(trimmed);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      onCancel();
    } else if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div className="close-dialog" onMouseDown={keepFocus}>
      <div className="close-dialog-panel" role="dialog" aria-modal="true" aria-labelledby={question} onKeyDown={onKeyDown}>
        <p id={question}>{message}</p>
        <input
          className="menu-input prompt-input"
          autoFocus
          aria-labelledby={question}
          placeholder={placeholder}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
        />
        {error !== null && (
          <p className="prompt-error" role="alert">
            {error}
          </p>
        )}
        <div>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="close-dialog-confirm" onClick={submit}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
