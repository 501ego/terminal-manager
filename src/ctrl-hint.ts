import { useEffect, useState } from "react";

const HOLD_MS = 400;

/** Whether Ctrl has been held alone for a moment, which asks what the keys with Ctrl do. */
export function useCtrlHint(): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    let timer = 0;
    const hide = (): void => {
      window.clearTimeout(timer);
      timer = 0;
      setShown(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Control") hide();
      else if (timer === 0) timer = window.setTimeout(() => setShown(true), HOLD_MS);
    };
    // On the window and before the terminal, which may stop them.
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", hide, true);
    window.addEventListener("mousedown", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      hide();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", hide, true);
      window.removeEventListener("mousedown", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, []);
  return shown;
}
