import { invoke } from "@tauri-apps/api/core";

let software = false;

/** Whether the window draws without a GPU: there a terminal made of text costs far less than one drawn with WebGL. */
export function softwareRendering(): boolean {
  return software;
}

/** Asks the app once, before any terminal is made; without an answer a GPU is assumed. */
export function loadRendering(): Promise<void> {
  return invoke<boolean>("software_rendering").then(
    (answer) => {
      software = answer;
    },
    () => undefined,
  );
}
