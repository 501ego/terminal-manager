import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { ChipMenu, type ChipItem } from "./chip-menu";
import { ChangesButton } from "./changes-button";
import { useGitChanges } from "./git-changes";
import { abbreviateHome, useHome } from "./home-path";
import { Icon, type IconName } from "./icons";
import { openFolder, openFolderInEditor } from "./open-folder";
import { IS_WINDOWS } from "./platform";
import { isBranchName, type PromptInfo } from "./prompt-info";
import type { ChipName } from "./settings";
import { shellWord } from "./shell-word";
import { logFailure } from "./app-log";
import { Tips } from "./tips";

interface Branches {
  current: string | null;
  local: { name: string; when: string }[];
  remote: { name: string; when: string }[];
}

interface Python {
  path: string;
  version: string;
}

interface PythonChoices {
  environments: Python[];
  conda: string[];
  installed: Python[];
  hasVenv: boolean;
}

interface NodeChoices {
  manager: "nvm" | "fnm" | null;
  versions: string[];
  wanted: string | null;
}

interface Choices {
  items: ChipItem[];
  note?: string;
  extra?: (query: string) => ChipItem | null;
}

type MenuKind = "folder" | "git" | "python" | "node";

const SEARCH: Record<MenuKind, string> = {
  folder: "Search folders",
  git: "Search or create a branch",
  python: "Search Python versions",
  node: "Search Node.js versions",
};
const ACTIVATE = IS_WINDOWS ? "Scripts/activate" : "bin/activate";

/** Where a menu reads its choices, and how it acts on the shell. */
interface Context {
  cwd: string;
  info: PromptInfo;
  /** Runs a command made of words; one without a safe form (null) stops it. */
  run: (...words: (string | null)[]) => void;
}

async function folderChoices({ cwd, run }: Context): Promise<Choices> {
  const names = await invoke<string[]>("list_dir", { cwd, dir: "", foldersOnly: true });
  const folders = names.map((name) => name.replace(/\/$/, ""));
  const hidden = (name: string): number => (name.startsWith(".") ? 1 : 0);
  const items: ChipItem[] = folders
    .sort((a, b) => hidden(a) - hidden(b))
    .map((name) => ({ label: name, group: "Go to", icon: "folder", run: () => run("cd", shellWord(name)) }));
  if (cwd !== "/") items.unshift({ label: "..", group: "Go to", icon: "up", note: "Parent folder", run: () => run("cd", "..") });
  items.push(
    { label: "Open in the file manager", group: "This folder", icon: "open", run: () => openFolder(cwd) },
    { label: "Open in VS Code", group: "This folder", icon: "open", run: () => openFolderInEditor(cwd) },
  );
  return { items };
}

async function branchChoices({ cwd, run }: Context): Promise<Choices> {
  const found = await invoke<Branches | null>("git_branches", { cwd });
  const { current, local, remote } = found ?? { current: null, local: [], remote: [] };
  return {
    items: [
      ...local.map(({ name, when }): ChipItem => {
        const isCurrent = name === current;
        return { label: name, group: "Branches", icon: "branch", note: when, current: isCurrent, run: () => (isCurrent ? undefined : run("git switch", shellWord(name))) };
      }),
      ...remote.map(({ name, when }): ChipItem => ({ label: name, group: "Only in the remote", icon: "branch", note: when, run: () => run("git switch --track", shellWord(name)) })),
    ],
    extra: (query) =>
      isBranchName(query) && local.every(({ name }) => name !== query)
        ? { label: `Create branch ${query}`, group: "New", icon: "plus", run: () => run("git switch -c", query) }
        : null,
  };
}

async function pythonChoices({ cwd, info, run }: Context): Promise<Choices> {
  const { environments, conda, installed, hasVenv } = await invoke<PythonChoices>("python_choices", { cwd });
  const near = (path: string): string => (path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path);
  const items: ChipItem[] = environments.map(({ path, version }) => {
    const current = path === info.venv;
    const activate = shellWord(`${near(path)}/${ACTIVATE}`);
    return { label: current ? near(path) : `Start ${near(path)}`, group: "Environments", icon: "python", note: version, current, run: () => (current ? undefined : run("source", activate)) };
  });
  items.push(...conda.map((path): ChipItem => ({ label: path, group: "Conda", icon: "python", current: path === info.conda, run: () => run("conda activate", shellWord(path)) })));
  if (info.venv !== "") items.push({ label: "Deactivate", group: "In use", icon: "close", detail: info.venv, run: () => run("deactivate") });
  if (info.conda !== "") items.push({ label: "Deactivate conda", group: "In use", icon: "close", detail: info.conda, run: () => run("conda deactivate") });
  if (!hasVenv) {
    items.push(
      ...installed.map(({ path, version }): ChipItem => ({
        label: `Create .venv with Python ${version} and start it`,
        group: "New environment",
        icon: "plus",
        detail: path,
        run: () => run(shellWord(path), `-m venv .venv && source .venv/${ACTIVATE}`),
      })),
    );
  }
  return { items, note: environments.length === 0 ? "This project has no Python environment yet. Once it has one, it starts by itself when you enter." : undefined };
}

async function nodeChoices({ cwd, info, run }: Context): Promise<Choices> {
  const { manager, versions, wanted } = await invoke<NodeChoices>("node_choices", { cwd });
  if (manager === null) {
    return { items: [], note: `Node.js ${info.node} is the only one found. Install nvm or fnm to have several and change them here.` };
  }
  const items = versions.map((version): ChipItem => {
    const current = version === `v${info.node}`;
    // The nvm of Windows takes no `v`.
    return { label: version, group: "Installed", icon: "node", current, run: () => (current ? undefined : run(`${manager} use`, shellWord(IS_WINDOWS ? version.slice(1) : version))) };
  });
  if (wanted !== null) items.unshift({ label: wanted, group: "Asked by the project", icon: "node", run: () => run(`${manager} use`, shellWord(wanted)) });
  return { items };
}

const CHOICES: Record<MenuKind, (context: Context) => Promise<Choices>> = {
  folder: folderChoices,
  git: branchChoices,
  python: pythonChoices,
  node: nodeChoices,
};

/** The name of the environment at `path`: its folder, or that of the project when it has a common name. */
function environmentName(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part !== "");
  const name = parts.at(-1) ?? "";
  return /^\.?v?env$/.test(name) ? (parts.at(-2) ?? name) : name;
}

/**
 * The chips `shown` of the prompt drawn by `prompt.bash`, inside `host`, which covers its first line (null while a
 * command runs). Each opens a menu whose choice is typed and run in the shell through `onRun`; one that cannot be
 * written as a command is told to `onRefused`. `moment` changes when git should be asked again.
 */
export function PromptChips({
  host,
  shown,
  cwd,
  branch,
  info,
  moment,
  onRun,
  onRefused,
  onChanges,
  onLeave,
}: Readonly<{
  host: HTMLElement | null;
  shown: readonly ChipName[];
  cwd: string;
  branch: string | null;
  info: PromptInfo;
  moment: string;
  onRun: (command: string) => void;
  onRefused: () => void;
  onChanges: () => void;
  /** The menu closed: the keyboard goes back to the terminal. */
  onLeave: () => void;
}>) {
  const home = useHome();
  const changes = useGitChanges(host !== null && branch !== null && shown.includes("git") ? cwd : null, moment);
  const [menu, setMenu] = useState<{ kind: MenuKind; anchor: DOMRect; choices: Choices | null } | null>(null);
  useEffect(() => {
    if (host === null) setMenu(null);
  }, [host]);
  if (host === null) return null;

  const run = (...words: (string | null)[]): void => {
    if (words.includes(null)) onRefused();
    else onRun(words.join(" "));
  };
  const open = (kind: MenuKind, button: HTMLElement): void => {
    const opened = { kind, anchor: button.getBoundingClientRect(), choices: null };
    setMenu(opened);
    CHOICES[kind]({ cwd, info, run })
      .catch((error: unknown): Choices => {
        logFailure(`${kind} menu`)(error);
        return { items: [] };
      })
      .then((choices) => setMenu((now) => (now === opened ? { ...opened, choices } : now)));
  };
  const chip = (kind: MenuKind, icon: IconName, text: string, title: string) => (
    <button type="button" className={`chip chip-${kind}`} data-tip={title} aria-expanded={menu?.kind === kind} onClick={(event) => open(kind, event.currentTarget)}>
      <Icon name={icon} size={13} />
      <span>{text}</span>
    </button>
  );
  const environment = info.venv === "" ? info.conda : environmentName(info.venv);

  return (
    <>
      {createPortal(
        <Tips className="chips">
          {shown.includes("user") && info.user !== "" && (
            <span className="chip" data-tip="User and computer">
              <Icon name="user" size={13} />
              <span>{info.user}</span>
            </span>
          )}
          {shown.includes("python") && (info.python !== "" || environment !== "") &&
            chip("python", "python", environment === "" ? info.python : `${environment} ${info.python}`, environment === "" ? "Python, without an environment" : `Python environment: ${info.venv || info.conda}`)}
          {shown.includes("node") && info.node !== "" && chip("node", "node", info.node, "Node.js version")}
          {shown.includes("folder") && chip("folder", "folder", abbreviateHome(cwd, home), `Go to another folder from ${cwd}`)}
          {shown.includes("git") && branch !== null && (
            <span className="chip-group">
              {chip("git", "branch", branch, "Change branch")}
              {changes !== null && <ChangesButton changes={changes} onClick={onChanges} />}
            </span>
          )}
        </Tips>,
        host,
      )}
      {menu !== null && (
        <ChipMenu
          key={menu.kind}
          anchor={menu.anchor}
          placeholder={SEARCH[menu.kind]}
          items={menu.choices?.items ?? null}
          note={menu.choices?.note}
          extra={menu.choices?.extra}
          onClose={() => {
            setMenu(null);
            onLeave();
          }}
        />
      )}
    </>
  );
}
