import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { CloseDialog } from "./close-dialog";
import { allThemes, isCustom, newTheme, withOwnScheme, withSavedTheme, withTheme, withValidThemes, withoutTheme } from "./custom-themes";
import { useFocusBack } from "./focus-back";
import { Icon, Keys, type IconName } from "./icons";
import { installedFonts } from "./installed-fonts";
import type { Profile } from "./tab-state";
import { CHIP_NAMES, FONT_FAMILIES, FONT_SIZES, SCROLLBACK_SIZES, zoomed, type ChipName, type Settings } from "./settings";
import { Card, Choice, RowText, Segments, Switch } from "./settings-controls";
import { ThemeEditor } from "./theme-editor";
import { ThemeGallery } from "./theme-gallery";
import { sameTheme } from "./theme-maker";
import { uiVariables, type Theme } from "./themes";

const CHIP_LABELS: Record<ChipName, string> = { user: "User", python: "Python", node: "Node.js", folder: "Folder", git: "Git" };

/** The chips of the prompt, each on or off. */
function ChipsShown({ value, onChange }: Readonly<{ value: readonly ChipName[]; onChange: (value: ChipName[]) => void }>) {
  return (
    <div className="set-row" role="group" aria-label="Chips shown">
      <RowText label="Chips shown" />
      <span className="segments">
        {CHIP_NAMES.map((name) => (
          <button key={name} type="button" aria-pressed={value.includes(name)} onClick={() => onChange(CHIP_NAMES.filter((other) => value.includes(other) !== (other === name)))}>
            {CHIP_LABELS[name]}
          </button>
        ))}
      </span>
    </div>
  );
}

const PAGES: readonly { id: string; label: string; icon: IconName }[] = [
  { id: "appearance", label: "Appearance", icon: "palette" },
  { id: "terminal", label: "Terminal", icon: "terminal" },
  { id: "tabs", label: "Tabs and panes", icon: "panes" },
  { id: "notifications", label: "Notifications", icon: "bell" },
  { id: "shortcuts", label: "Shortcuts", icon: "keyboard" },
  { id: "advanced", label: "Advanced", icon: "wrench" },
];

const SHORTCUTS: readonly (readonly [string, readonly (readonly [string, string])[]])[] = [
  [
    "Tabs",
    [
      ["New tab", "Ctrl+T"],
      ["Close tab", "Ctrl+Shift+W"],
      ["Reopen closed tab", "Ctrl+Shift+T"],
      ["Next tab", "Ctrl+Tab"],
      ["Tab by its number", "Ctrl+1…9"],
      ["Rename tab", "F2"],
    ],
  ],
  [
    "Panes",
    [
      ["Split right", "Alt+Shift+→"],
      ["Split down", "Alt+Shift+↓"],
      ["Go to the pane beside", "Ctrl+Shift+Arrows"],
    ],
  ],
  [
    "Terminal",
    [
      ["Find", "Ctrl+F"],
      ["Previous and next command", "Ctrl+Shift+PgUp/PgDn"],
      ["Copy the output of a command", "Ctrl+Shift+O"],
      ["Undo in the prompt of Claude", "Ctrl+Z"],
      ["Bigger text", "Ctrl++"],
      ["Smaller text", "Ctrl+−"],
      ["Default text size", "Ctrl+0"],
    ],
  ],
  [
    "App",
    [
      ["Search everything", "Ctrl+K"],
      ["View changes", "Ctrl+Shift+G"],
      ["Claude session history", "Ctrl+Shift+H"],
      ["Settings", "Ctrl+,"],
    ],
  ],
];

/**
 * Dialog editing `settings` live, in pages: every control reports the next settings through `onChange`; the close button,
 * Esc and a click outside call `onClose`. A new theme starts from `shownTheme`, the one on screen. A theme being changed
 * moves the dialog to a side and goes to `onTry` for the app to show it; the app can be used meanwhile, to see the theme at
 * work. Otherwise the dialog is modal.
 */
export function SettingsDialog({
  settings,
  shownTheme,
  profiles,
  onChange,
  onTry,
  onClose,
}: Readonly<{ settings: Settings; shownTheme: Theme; profiles: Profile[]; onChange: (next: Settings) => void; onTry: (theme: Theme | null) => void; onClose: () => void }>) {
  const [page, setPage] = useState(PAGES[0].id);
  // The theme being made or changed, as it was at the start, the one it was made from, and the one its editor is painted
  // with, which could not be used in colors that do not read; null while there is none.
  const [draft, setDraft] = useState<{ theme: Theme; start: Theme; from: Theme; paint: Theme } | null>(null);
  const tried = draft?.theme;
  useEffect(() => {
    if (tried === undefined) return;
    onTry(withOwnScheme(tried));
    return () => onTry(null);
  }, [tried, onTry]);
  // What waits for the user to give up the changes to a theme.
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const [deleting, setDeleting] = useState<Theme | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useFocusBack();
  // What had the focus may be gone or turned off by what it did, and without it here Esc would reach nobody.
  useEffect(() => {
    const focused = document.activeElement;
    if (focused === null || focused === document.body || focused.matches(":disabled")) panelRef.current?.focus();
  });
  // The family in use stays listed even when it is missing here.
  const [fonts] = useState(() => {
    const installed = installedFonts();
    return FONT_FAMILIES.filter((family) => family === settings.fontFamily || installed.includes(family));
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key !== "Escape") return;
    if (draft === null) onClose();
    else leave(() => undefined);
  };
  /** Closes the theme being changed and then runs `then`, once the user agrees to lose its changes if it has any. */
  const leave = (then: () => void): void => {
    const go = (): void => {
      setDraft(null);
      then();
    };
    if (draft === null || sameTheme(draft.theme, draft.start)) go();
    else setLeaving(() => go);
  };
  /** Opens a theme of the user, or a new one with the colors of a theme of the app. */
  const edit = (from: Theme, asNew = !isCustom(from)): void => {
    const theme = asNew ? newTheme(from, allThemes(settings)) : from;
    setDraft({ theme, start: theme, from, paint: shownTheme });
  };
  /** Saves the theme and uses it; its editor stays open, now in its colors. */
  const apply = (): void => {
    if (draft === null) return;
    const theme = withOwnScheme({ ...draft.theme, label: draft.theme.label.trim() });
    onChange(withSavedTheme(settings, theme));
    setDraft({ ...draft, theme, start: theme, paint: theme });
  };
  const save = (): void => {
    apply();
    setDraft(null);
  };
  const set =
    <K extends keyof Settings>(field: K) =>
    (value: Settings[K]): void =>
      onChange({ ...settings, [field]: value });

  const pages: Record<string, ReactNode> = {
    appearance: (
      <>
        <Card>
          <Switch label="Follow the system" help="A light and a dark theme, as the system changes mode" checked={settings.followSystem} onChange={(followSystem) => onChange(withValidThemes({ ...settings, followSystem }))} />
        </Card>
        <ThemeGallery
          settings={settings}
          onChoose={(theme) => onChange(withTheme(settings, theme))}
          onNew={() => edit(shownTheme, true)}
          onEdit={edit}
          onDelete={setDeleting}
        />
        <Card title="Text">
          <Choice label="Font" value={settings.fontFamily} options={fonts.map((font) => [font, font] as const)} onChange={set("fontFamily")} />
          <div className="set-row" role="group" aria-label="Font size">
            <RowText label="Font size" />
            <span className="stepper">
              <button type="button" aria-label="Smaller" disabled={settings.fontSize <= FONT_SIZES[0]} onClick={() => set("fontSize")(zoomed(settings.fontSize, -1))}>
                −
              </button>
              <output>{settings.fontSize}</output>
              <button type="button" aria-label="Bigger" disabled={settings.fontSize >= FONT_SIZES[FONT_SIZES.length - 1]} onClick={() => set("fontSize")(zoomed(settings.fontSize, 1))}>
                +
              </button>
            </span>
          </div>
          <Segments
            label="Minimum contrast"
            help="Shifts the color of a text too close to its background"
            value={settings.minContrast}
            options={[[1, "Off"], [4.5, "Normal"], [7, "High"]]}
            onChange={set("minContrast")}
          />
        </Card>
        <Card title="Cursor">
          <Segments label="Shape" value={settings.cursorStyle} options={[["block", "█ Block"], ["bar", "▏Bar"], ["underline", "▁ Line"]]} onChange={set("cursorStyle")} />
          <Switch label="Blink" checked={settings.cursorBlink} onChange={set("cursorBlink")} />
        </Card>
      </>
    ),
    terminal: (
      <>
        <Card title="Shell">
          <Choice
            label="Default profile"
            help="The shell of a new tab"
            value={settings.defaultProfile ?? ""}
            options={[["", "First available"], ...profiles]}
            onChange={(value) => set("defaultProfile")(value === "" ? null : value)}
          />
          <Choice label="Scrollback" help="Lines each terminal keeps" value={settings.scrollback} options={SCROLLBACK_SIZES.map((size) => [size, size.toLocaleString("en")] as const)} onChange={set("scrollback")} />
          <Segments
            label="Line between commands"
            help="Its color tells whether the command failed"
            value={settings.commandSeparator}
            options={[["off", "Off"], ["left", "Left"], ["center", "Center"], ["right", "Right"]]}
            onChange={set("commandSeparator")}
          />
        </Card>
        <Card title="Prompt of Bash">
          <Switch label="Chips with menus" help="Instead of your own prompt, in the tabs you open from now on" checked={settings.promptChips} onChange={set("promptChips")} />
          {settings.promptChips && <ChipsShown value={settings.chips} onChange={set("chips")} />}
          <Switch
            label="Start the Python environment of the folder"
            help="A .venv, venv or env that you have started by hand once, in the tabs you open from now on"
            checked={settings.autoVenv}
            onChange={set("autoVenv")}
          />
        </Card>
        <Card title="Mouse and clipboard">
          <Switch label="Click moves the cursor" help="In the command being typed" checked={settings.clickMovesCursor} onChange={set("clickMovesCursor")} />
          <Switch label="Copy on select" checked={settings.copyOnSelect} onChange={set("copyOnSelect")} />
          <Switch label="Confirm a paste of several lines" checked={settings.confirmMultilinePaste} onChange={set("confirmMultilinePaste")} />
        </Card>
      </>
    ),
    tabs: (
      <Card>
        <Switch label="Open new tabs in the current folder" checked={settings.newTabHere} onChange={set("newTabHere")} />
        <Switch label="Folder and git branch under each tab" checked={settings.tabDetails} onChange={set("tabDetails")} />
        <Switch label="Dim the panes without focus" checked={settings.dimPanes} onChange={set("dimPanes")} />
        <Switch label="Confirm before closing the window" checked={settings.confirmClose} onChange={set("confirmClose")} />
      </Card>
    ),
    notifications: (
      <Card>
        <Segments
          label="Notify me"
          help="Only while another window is in front"
          value={settings.notify}
          options={[["off", "Never"], ["commands", "Long commands"], ["all", "Also Claude"]]}
          onChange={set("notify")}
        />
      </Card>
    ),
    shortcuts: SHORTCUTS.map(([title, rows]) => (
      <Card key={title} title={title}>
        {rows.map(([label, keys]) => (
          <div key={label} className="set-row">
            <RowText label={label} />
            <Keys keys={keys} />
          </div>
        ))}
      </Card>
    )),
    advanced: (
      <Card>
        <Switch
          label="Debug log"
          help="Writes debug.log in the data folder of the app; turn it on to reproduce a bug"
          checked={settings.debugLog}
          onChange={set("debugLog")}
        />
      </Card>
    ),
  };

  return (
    <div
      className={draft !== null ? "close-dialog clear side" : page === "appearance" ? "close-dialog clear" : "close-dialog"}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && draft === null) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="settings-panel"
        style={draft === null ? undefined : ({ ...uiVariables(draft.paint.ui), colorScheme: draft.paint.scheme } as CSSProperties)}
        role="dialog"
        aria-modal={draft === null ? true : undefined}
        aria-label="Settings"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {draft === null && (<nav>
          <h2>Settings</h2>
          {PAGES.map(({ id, label, icon }, position) => (
            <button key={id} type="button" autoFocus={position === 0} aria-current={id === page ? "page" : undefined} onClick={() => setPage(id)}>
              <Icon name={icon} />
              {label}
            </button>
          ))}
        </nav>)}
        <main key={draft === null ? page : "theme"}>
          <header>
            <h2>{draft === null ? PAGES.find(({ id }) => id === page)?.label : settings.customThemes.some(({ id }) => id === draft.theme.id) ? "Edit theme" : "New theme"}</h2>
            <button type="button" className="ib ib-24" aria-label="Close" title="Close (Esc)" onClick={() => leave(onClose)}>
              <Icon name="close" />
            </button>
          </header>
          {draft === null ? (
            <div className="set-page">{pages[page]}</div>
          ) : (
            <ThemeEditor theme={draft.theme} from={draft.from} themes={allThemes(settings)} onChange={(theme) => setDraft((open) => open && { ...open, theme })} onApply={apply} onSave={save} onCancel={() => leave(() => undefined)} />
          )}
        </main>
      </div>
      {leaving !== null && (
        <CloseDialog
          message="Leave without saving the changes to this theme?"
          confirmLabel="Discard changes"
          onCancel={() => setLeaving(null)}
          onConfirm={() => {
            setLeaving(null);
            leaving();
          }}
        />
      )}
      {deleting !== null && (
        <CloseDialog
          message={`Delete the theme "${deleting.label}"?`}
          confirmLabel="Delete"
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            onChange(withoutTheme(settings, deleting.id));
            setDeleting(null);
          }}
        />
      )}
    </div>
  );
}
