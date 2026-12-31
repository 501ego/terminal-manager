import { afterEach, expect, test, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

async function load(userAgent: string, clipboard: object) {
  vi.resetModules();
  vi.stubGlobal("navigator", { userAgent, clipboard });
  return import("./clipboard");
}

afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockClear();
});

test("copies through the backend on Linux and through the webview on Windows", async () => {
  const writeText = vi.fn(() => Promise.resolve());
  await (await load("X11; Linux x86_64", { writeText })).copyText("hola");
  expect(invoke).toHaveBeenCalledWith("copy_text", { text: "hola" });
  expect(writeText).not.toHaveBeenCalled();

  invoke.mockClear();
  await (await load("Windows NT 10.0", { writeText })).copyText("hola");
  expect(writeText).toHaveBeenCalledWith("hola");
  expect(invoke).not.toHaveBeenCalled();
});

test("finds the PNG image on the clipboard, or null", async () => {
  const image = new Blob(["png"]);
  const items = [{ types: ["text/html"] }, { types: ["image/png"], getType: () => Promise.resolve(image) }];
  expect(await (await load("Linux", { read: () => Promise.resolve(items) })).clipboardImage()).toBe(image);
  expect(await (await load("Linux", { read: () => Promise.resolve([]) })).clipboardImage()).toBeNull();
});
