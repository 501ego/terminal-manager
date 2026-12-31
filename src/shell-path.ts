const PLAIN = /^[\w@%+=:,./-]+$/;
const DRIVE = /^([A-Za-z]):\\/;

/** `path` of this computer as the shell of `profile` takes it: quoted when needed, and with the drives WSL mounts. */
export function shellPath(profile: string, path: string): string {
  if (profile === "cmd") return `"${path}"`;
  const local = profile.startsWith("wsl:")
    ? path.replace(DRIVE, (_, drive: string) => `/mnt/${drive.toLowerCase()}/`).replaceAll("\\", "/")
    : path;
  return PLAIN.test(local) ? local : `'${local.replaceAll("'", String.raw`'\''`)}'`;
}
