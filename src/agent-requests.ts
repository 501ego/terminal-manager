import { displayTitle, hasClaudeWork, hidesCommands, reducer, type Action, type Section, type State, type Tab } from "./tab-state";

/** A request Claude sent with `tm.mjs`, validated by the `agent_request` command; `tab` is the tab it comes from. */
export type AgentRequest = { id: string; tab: string } & (
  | { op: "list" }
  | { op: "open"; cwd: string; claude: string | null; section: string | null }
  | { op: "close"; ids: string[] }
  | { op: "move"; ids: string[]; section: string | null }
  | { op: "rename"; target: string; name: string }
  | { op: "section-add"; name: string }
  | { op: "section-delete"; section: string }
);

/** The JSON document Claude gets back; `ok` is false when any part of the request was refused. */
export interface AgentReply {
  ok: boolean;
  [field: string]: unknown;
}

/** What a request leads to: the actions to dispatch, the reply for Claude and the notice for the user, if any. */
export interface AgentAnswer {
  actions: Action[];
  reply: AgentReply;
  notice: string | null;
}

/** A request that cannot be applied; its message tells Claude why. */
class Refusal extends Error {}

/** Whether the terminal of a tab has printed nothing for long enough to count as quiet. */
export type IsQuiet = (tabId: string) => boolean;

/** A section and the actions that create it, none when it already exists. */
interface SectionTarget {
  section: Section;
  actions: Action[];
}

const SECTION_ID = /^\d+$/;
/** Longest title and folder `list` shows: terminal output sets both, so it must not be able to fill Claude's context. */
const MAX_LISTED_TITLE = 120;
const MAX_LISTED_PATH = 260;

/**
 * Why tab `id` must stay open when the request comes from tab `caller`, or null when it is idle and can be closed.
 * A tab is idle when closing it interrupts nothing: no command, no Claude turn or background task, no unsaved text.
 * The flags alone do not prove it, since another Stop hook can make Claude go on after its `stop` event: the terminal
 * must be quiet too (`settledTabs` follows the same rule).
 */
function closeRefusal(state: State, id: string, caller: string, isQuiet: IsQuiet): string | null {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab === undefined) return "no tab has this id";
  if (id === caller) return "the request comes from this tab";
  if (state.tabs.length === 1) return "it is the last tab: closing it closes the app";
  if (tab.dirty === true) return "it has unsaved text";
  if (tab.doc !== undefined || tab.status === "failed") return null;
  if (tab.claudeWaiting === true) return "Claude waits for the user there";
  if (tab.claudeBusy === true) return "Claude is working there";
  if (tab.claudeBackground === "unknown") return "the last turn of Claude was cut short, so its background tasks may still run there";
  if (tab.claudeBackground !== undefined) return "Claude left background tasks running there";
  if (tab.commandRunning === true && tab.claudeActive !== true) return "a command is running there";
  if (!isQuiet(id)) return "it printed something a moment ago, so work may still be running there";
  return hidesCommands(tab) ? "its shell does not report whether a command is running" : null;
}

function describeSection({ id, name }: Section) {
  return { id, name };
}

/** What the Claude session of `tab` is doing; `saved` when it is not running and the user can resume it there. */
function claudeState(tab: Tab, isQuiet: IsQuiet): "saved" | "waiting" | "working" | "idle" {
  if (tab.claudeActive !== true) return "saved";
  if (tab.claudeWaiting === true) return "waiting";
  return hasClaudeWork(tab) || !isQuiet(tab.id) ? "working" : "idle";
}

function describeClaude(tab: Tab, isQuiet: IsQuiet) {
  if (tab.claudeActive !== true && tab.claudeSession === null) return null;
  return { session: tab.claudeSession, state: claudeState(tab, isQuiet) };
}

function describeTab(state: State, tab: Tab, caller: string, isQuiet: IsQuiet) {
  return {
    id: tab.id,
    title: displayTitle(tab).slice(0, MAX_LISTED_TITLE),
    section: state.sections.find((section) => section.id === tab.sectionId)?.name ?? null,
    ...(tab.doc === undefined ? { cwd: tab.cwd?.slice(0, MAX_LISTED_PATH) ?? null } : { file: tab.doc }),
    claude: describeClaude(tab, isQuiet),
    cannotClose: closeRefusal(state, tab.id, caller, isQuiet),
  };
}

/** The section named `name`, ignoring case; undefined when there is none. */
function sectionNamed(state: State, name: string): Section | undefined {
  const named = state.sections.filter((section) => section.name.toLowerCase() === name.toLowerCase());
  if (named.length > 1) {
    throw new Refusal(`several sections have that name; use an id: ${named.map((section) => section.id).join(", ")}`);
  }
  return named[0];
}

/** The section `ref` points at, by id or else by name; undefined when there is none. */
function findSection(state: State, ref: string): Section | undefined {
  return state.sections.find((section) => section.id === ref) ?? sectionNamed(state, ref);
}

function newSection(state: State, name: string): SectionTarget {
  const add: Action = { type: "sectionAdd", name };
  const { sections } = reducer(state, add);
  return { section: sections[sections.length - 1], actions: [add] };
}

/** The section `ref` points at, created when no section has that name; an unknown id is refused. */
function targetSection(state: State, ref: string): SectionTarget {
  const section = findSection(state, ref);
  if (section !== undefined) return { section, actions: [] };
  if (SECTION_ID.test(ref)) throw new Refusal("no section has that id");
  return newSection(state, ref);
}

function countTabs(count: number): string {
  return count === 1 ? "1 tab" : `${count} tabs`;
}

function openTab(state: State, request: Extract<AgentRequest, { op: "open" }>, isQuiet: IsQuiet): AgentAnswer {
  const { cwd, claude } = request;
  const like = state.tabs.find((tab) => tab.id === request.tab)?.claudeSession ?? null;
  const target = request.section === null ? null : targetSection(state, request.section);
  const actions: Action[] = [
    ...(target?.actions ?? []),
    {
      type: "addBackground",
      // cmd does not tell when a command starts, so `close` would refuse the tab that Claude itself opened.
      profile: "bash",
      title: claude ?? (cwd.split(/[\\/]/).at(-1) || cwd),
      cwd,
      sectionId: target?.section.id ?? null,
      command: claude === null ? undefined : { kind: "named", name: claude, like },
    },
  ];
  const next = actions.reduce(reducer, state);
  const tab = next.tabs[next.tabs.length - 1];
  return {
    actions,
    reply: {
      ok: true,
      tab: describeTab(next, tab, request.tab, isQuiet),
      shell: claude === null ? "starts when the user opens the tab" : "starting Claude",
    },
    notice: `Claude opened tab "${tab.title}"`,
  };
}

function closeTabs(state: State, request: Extract<AgentRequest, { op: "close" }>, isQuiet: IsQuiet): AgentAnswer {
  const actions: Action[] = [];
  const closed: string[] = [];
  const refused: { id: string; reason: string }[] = [];
  let next = state;
  for (const id of new Set(request.ids)) {
    const reason = closeRefusal(next, id, request.tab, isQuiet);
    if (reason !== null) {
      refused.push({ id, reason });
      continue;
    }
    const close: Action = { type: "close", id };
    actions.push(close);
    closed.push(id);
    next = reducer(next, close);
  }
  return {
    actions,
    reply: { ok: refused.length === 0, closed, refused },
    notice: closed.length === 0 ? null : `Claude closed ${countTabs(closed.length)}`,
  };
}

function moveTabs(state: State, request: Extract<AgentRequest, { op: "move" }>): AgentAnswer {
  const ids = [...new Set(request.ids)];
  const unknown = ids.filter((id) => !state.tabs.some((tab) => tab.id === id));
  if (unknown.length > 0) throw new Refusal(`no tab has id ${unknown.join(", ")}; nothing was moved`);
  const target = request.section === null ? null : targetSection(state, request.section);
  const sectionId = target?.section.id ?? null;
  return {
    actions: [...(target?.actions ?? []), ...ids.map((id): Action => ({ type: "move", id, beforeId: null, sectionId }))],
    reply: { ok: true, moved: ids, section: target === null ? null : describeSection(target.section) },
    notice: `Claude moved ${countTabs(ids.length)} ${target === null ? "outside any section" : `to section "${target.section.name}"`}`,
  };
}

function renameTab(state: State, request: Extract<AgentRequest, { op: "rename" }>, isQuiet: IsQuiet): AgentAnswer {
  const { target, name } = request;
  const rename: Action = { type: "fixTitle", id: target, title: name };
  const renamed = reducer(state, rename);
  const tab = renamed.tabs.find((candidate) => candidate.id === target);
  if (tab === undefined) throw new Refusal(`no tab has id ${target}; nothing was renamed`);
  return {
    actions: [rename],
    reply: { ok: true, tab: describeTab(renamed, tab, request.tab, isQuiet) },
    notice: `Claude renamed a tab to "${name}"`,
  };
}

function addSection(state: State, name: string): AgentAnswer {
  const existing = sectionNamed(state, name);
  const { section, actions } = existing === undefined ? newSection(state, name) : { section: existing, actions: [] };
  const created = existing === undefined;
  return {
    actions,
    reply: { ok: true, section: describeSection(section), created },
    notice: created ? `Claude created section "${section.name}"` : null,
  };
}

function deleteSection(state: State, ref: string): AgentAnswer {
  const section = findSection(state, ref);
  if (section === undefined) throw new Refusal("no section has that name or id");
  const kept = state.tabs.filter((tab) => tab.sectionId === section.id).map((tab) => tab.id);
  return {
    actions: [{ type: "sectionDelete", id: section.id }],
    reply: { ok: true, section: describeSection(section), tabsNowOutsideAnySection: kept },
    notice: `Claude deleted section "${section.name}"`,
  };
}

function answer(state: State, request: AgentRequest, isQuiet: IsQuiet): AgentAnswer {
  switch (request.op) {
    case "list":
      return {
        actions: [],
        reply: {
          ok: true,
          thisTab: request.tab,
          sections: state.sections.map(describeSection),
          tabs: state.tabs.map((tab) => describeTab(state, tab, request.tab, isQuiet)),
        },
        notice: null,
      };
    case "open":
      return openTab(state, request, isQuiet);
    case "close":
      return closeTabs(state, request, isQuiet);
    case "move":
      return moveTabs(state, request);
    case "rename":
      return renameTab(state, request, isQuiet);
    case "section-add":
      return addSection(state, request.name);
    case "section-delete":
      return deleteSection(state, request.section);
  }
}

/**
 * Works out the answer to `request` over `state` without changing anything: the caller dispatches `actions` and sends
 * `reply`. A tab whose terminal is not quiet (`isQuiet`) counts as working. A request that cannot be applied gives no
 * actions and a reply with its `error`.
 */
export function answerRequest(state: State, request: AgentRequest, isQuiet: IsQuiet): AgentAnswer {
  try {
    return answer(state, request, isQuiet);
  } catch (error: unknown) {
    if (!(error instanceof Refusal)) throw error;
    return { actions: [], reply: { ok: false, error: error.message }, notice: null };
  }
}
