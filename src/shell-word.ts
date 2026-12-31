const PLAIN = /^[\w@%+=:,./-]+$/;
/** In a terminal these act as keys, so a name that has one could run a command. */
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const DRIVE = /^([A-Za-z]):\\/;

/** `text` as one word of bash; null when it is empty or has control characters. */
export function shellWord(text: string): string | null {
  if (text === "" || CONTROL.test(text)) return null;
  // A name such as `-x` would be an option.
  const safe = text.startsWith("-") ? `./${text}` : text;
  return PLAIN.test(safe) ? safe : `'${safe.replaceAll("'", String.raw`'\''`)}'`;
}

/** `path` of this computer as the shell of `profile` takes it, with the drives WSL mounts; null as in `shellWord`. */
export function shellPath(profile: string, path: string): string | null {
  if (profile === "cmd") return CONTROL.test(path) ? null : `"${path}"`;
  if (!profile.startsWith("wsl:")) return shellWord(path);
  return shellWord(path.replace(DRIVE, (_, drive: string) => `/mnt/${drive.toLowerCase()}/`).replaceAll("\\", "/"));
}

/** `path` as Claude Code takes a file named in a prompt; null when it has control characters. */
export function claudeFile(path: string): string | null {
  if (CONTROL.test(path)) return null;
  return path.includes(" ") ? `@"${path}"` : `@${path}`;
}
