import { useState, type KeyboardEvent, type ReactNode } from "react";
import { useFocusBack } from "./focus-back";
import { Icon, Keys, type IconName } from "./icons";
import { installedFonts } from "./installed-fonts";
import type { Profile } from "./tab-state";
import { CHIP_NAMES, DEFAULT_SETTINGS, FONT_FAMILIES, FONT_SIZES, SCROLLBACK_SIZES, zoomed, type ChipName, type Settings } from "./settings";
import { themeById, themesFor, type ThemeId } from "./themes";

function Card({ title, children }: Readonly<{ title?: string; children: ReactNode }>) {
  return (
    <section className="set-card">
      {title !== undefined && <h3>{title}</h3>}
      <div>{children}</div>
    </section>
  );
}

function RowText({ label, help }: Readonly<{ label: string; help?: string }>) {
  return (
    <span className="set-text">
      <span>{label}</span>
      {help !== undefined && <small>{help}</small>}
    </span>
  );
}

function Switch({ label, help, checked, onChange }: Readonly<{ label: string; help?: string; checked: boolean; onChange: (checked: boolean) => void }>) {
  return (
    <label className="set-row">
      <RowText label={label} help={help} />
      <input type="checkbox" role="switch" className="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

type Options<T> = readonly (readonly [T, string])[];

/** A few options side by side. */
function Segments<T extends string | number>({
  label,
  help,
  value,
  options,
  onChange,
}: Readonly<{ label: string; help?: string; value: T; options: Options<T>; onChange: (value: T) => void }>) {
  return (
    <div className="set-row" role="group" aria-label={label}>
      <RowText label={label} help={help} />
      <span className="segments">
        {options.map(([option, text]) => (
          <button key={option} type="button" aria-pressed={option === value} onClick={() => onChange(option)}>
            {text}
          </button>
        ))}
      </span>
    </div>
  );
}

function Choice<T extends string | number>({
  label,
  help,
  value,
  options,
  onChange,
}: Readonly<{ label: string; help?: string; value: T; options: Options<T>; onChange: (value: T) => void }>) {
  return (
    <label className="set-row">
      <RowText label={label} help={help} />
      <select
        value={value}
        onChange={(event) => {
          const chosen = options.find(([option]) => String(option) === event.target.value);
          if (chosen !== undefined) onChange(chosen[0]);
        }}
      >
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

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

/** Every theme as a small terminal painted with its own colors. */
function ThemeGallery({ title, scheme, value, onChange }: Readonly<{ title: string; scheme: "dark" | "light" | null; value: ThemeId; onChange: (id: ThemeId) => void }>) {
  return (
    <section className="set-card">
      <h3>{title}</h3>
      <div className="themes">
        {themesFor(scheme).map(({ id, label, ui, terminal }) => (
          <button key={id} type="button" className="theme" aria-pressed={id === value} onClick={() => onChange(id)}>
            <span className="theme-window" style={{ background: ui.bg, color: ui.text }}>
              <span className="theme-side" style={{ background: ui.deep }}>
                <i style={{ background: ui.accent }} />
                <i style={{ background: ui.border }} />
                <i style={{ background: ui.border }} />
              </span>
              <span className="theme-text">
                <span>
                  <b style={{ color: terminal.green }}>~/app</b> <b style={{ color: terminal.magenta }}>main</b>
                </span>
                <span>
                  <b style={{ color: terminal.blue }}>npm</b> test
                </span>
                <span>
                  <b style={{ color: terminal.yellow }}>42 ok</b> <b style={{ color: terminal.red }}>1 fail</b>
                </span>
              </span>
            </span>
            {label}
          </button>
        ))}
      </div>
    </section>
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
 * Modal editing `settings` live, in pages: every control reports the next settings through `onChange`; Done, Esc and a
 * click outside call `onClose`. Every value comes from a fixed option list or a switch.
 */
export function SettingsDialog({
  settings,
  profiles,
  onChange,
  onClose,
}: Readonly<{ settings: Settings; profiles: Profile[]; onChange: (next: Settings) => void; onClose: () => void }>) {
  const [page, setPage] = useState(PAGES[0].id);
  useFocusBack();
  // The family in use stays listed even when it is missing here.
  const [fonts] = useState(() => {
    const installed = installedFonts();
    return FONT_FAMILIES.filter((family) => family === settings.fontFamily || installed.includes(family));
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") onClose();
  };
  const set =
    <K extends keyof Settings>(field: K) =>
    (value: Settings[K]): void =>
      onChange({ ...settings, [field]: value });

  /** A light theme in use becomes the one of the light mode. */
  const followSystem = (on: boolean): void => {
    const themes = on && themeById(settings.theme).scheme === "light" ? { theme: DEFAULT_SETTINGS.theme, lightTheme: settings.theme } : {};
    onChange({ ...settings, ...themes, followSystem: on });
  };

  const pages: Record<string, ReactNode> = {
    appearance: (
      <>
        <Card>
          <Switch label="Follow the system" help="A light and a dark theme, as the system changes mode" checked={settings.followSystem} onChange={followSystem} />
        </Card>
        <ThemeGallery title={settings.followSystem ? "Dark mode" : "Theme"} scheme={settings.followSystem ? "dark" : null} value={settings.theme} onChange={set("theme")} />
        {settings.followSystem && <ThemeGallery title="Light mode" scheme="light" value={settings.lightTheme} onChange={set("lightTheme")} />}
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
            options={[[1, "Off"], [3, "Medium"], [4.5, "High"]]}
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
            help="A .venv, venv or env made on this computer, in the tabs you open from now on"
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
      className="close-dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="settings-panel" role="dialog" aria-modal="true" aria-label="Settings" tabIndex={-1} onKeyDown={onKeyDown}>
        <nav>
          <h2>Settings</h2>
          {PAGES.map(({ id, label, icon }, position) => (
            <button key={id} type="button" autoFocus={position === 0} aria-current={id === page ? "page" : undefined} onClick={() => setPage(id)}>
              <Icon name={icon} />
              {label}
            </button>
          ))}
        </nav>
        <main key={page}>
          <header>
            <h2>{PAGES.find(({ id }) => id === page)?.label}</h2>
            <button type="button" className="ib ib-24" aria-label="Close" title="Close (Esc)" onClick={onClose}>
              <Icon name="close" />
            </button>
          </header>
          <div className="set-page">{pages[page]}</div>
        </main>
      </div>
    </div>
  );
}
