/** Tells, from what a shell prints, when its prompt is back; each call reports one print and returns whether it is. */
export interface PromptWatcher {
  /** The app's window title (see `titleCwd`). */
  onTitle: () => boolean;
  /** The OSC 133 mark of a prompt (`133;A`). */
  onPromptMark: () => boolean;
}

/**
 * Watches the prompt of a shell. A `marked` shell prints the app's title and then a prompt mark at every prompt, and
 * neither is enough alone: a `cd` in the middle of a line (`cd web && npm run dev`) prints the title with the rest of
 * the line still to run, and any program, such as a remote shell, can print the mark. Other shells print only the title.
 */
export function watchPrompt(marked: boolean): PromptWatcher {
  let titled = false;
  return {
    onTitle: () => {
      titled = marked;
      return !marked;
    },
    onPromptMark: () => {
      const back = titled;
      titled = false;
      return back;
    },
  };
}
