import { useState, type KeyboardEvent, type ReactNode } from "react";
import { installedFonts } from "./installed-fonts";
import type { Profile } from "./tab-state";
import { CURSOR_STYLES, FONT_FAMILIES, FONT_SIZES, SCROLLBACK_SIZES, SEPARATOR_STYLES, type Settings } from "./settings";
import { THEMES } from "./themes";

function Group({ title, children }: Readonly<{ title: string; children: ReactNode }>) {
  return (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Toggle({ label, title, checked, onChange }: Readonly<{ label: string; title?: string; checked: boolean; onChange: (checked: boolean) => void }>) {
  return (
    <label title={title}>
      {label}
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

/** A select over the fixed `options` (value and label); only one of them is ever reported. */
function Choice<T extends string | number>({
  label,
  title,
  value,
  options,
  onChange,
}: Readonly<{ label: string; title?: string; value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void }>) {
  return (
    <label title={title}>
      {label}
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

const themes = THEMES.map(({ id, label }) => [id, label] as const);

const same = <T extends string | number>(values: readonly T[]): (readonly [T, string])[] => values.map((value) => [value, String(value)]);

/**
 * Modal editing `settings` live: every select and checkbox reports the next settings through `onChange`;
 * the Close button and Esc call `onClose`. Every value comes from a fixed option list or a checkbox.
 */
export function SettingsDialog({
  settings,
  profiles,
  onChange,
  onClose,
}: Readonly<{ settings: Settings; profiles: Profile[]; onChange: (next: Settings) => void; onClose: () => void }>) {
  // The family in use stays listed even when it is missing here.
  const [fonts] = useState(() => {
    const installed = installedFonts();
    return FONT_FAMILIES.filter((family) => family === settings.fontFamily || installed.includes(family));
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      onClose();
    }
  };
  const update = <K extends keyof Settings>(field: K, value: Settings[K]): void => {
    onChange({ ...settings, [field]: value });
  };

  return (
    <div className="close-dialog">
      <div className="settings-panel" role="dialog" aria-modal="true" aria-label="Settings" onKeyDown={onKeyDown}>
        <div className="settings-groups">
          <Group title="Appearance">
            <Toggle label="Follow the light or dark mode of the system" checked={settings.followSystem} onChange={(value) => update("followSystem", value)} />
            <Choice label={settings.followSystem ? "Dark theme" : "Theme"} value={settings.theme} options={themes} onChange={(value) => update("theme", value)} />
            {settings.followSystem && <Choice label="Light theme" value={settings.lightTheme} options={themes} onChange={(value) => update("lightTheme", value)} />}
            <Choice label="Font" value={settings.fontFamily} options={same(fonts)} onChange={(value) => update("fontFamily", value)} />
            <Choice label="Font size" value={settings.fontSize} options={same(FONT_SIZES)} onChange={(value) => update("fontSize", value)} />
            <Choice label="Cursor" value={settings.cursorStyle} options={same(CURSOR_STYLES)} onChange={(value) => update("cursorStyle", value)} />
            <Toggle label="Cursor blink" checked={settings.cursorBlink} onChange={(value) => update("cursorBlink", value)} />
            <Choice
              label="Command separators"
              value={settings.commandSeparator}
              options={same(SEPARATOR_STYLES)}
              onChange={(value) => update("commandSeparator", value)}
            />
            <Choice
              label="Minimum text contrast"
              title="Shifts the color of a text too close to its background"
              value={settings.minContrast}
              options={[[1, "off"], [3, "medium"], [4.5, "high"]]}
              onChange={(value) => update("minContrast", value)}
            />
            <Toggle label="Folder and git branch under each tab" checked={settings.tabDetails} onChange={(value) => update("tabDetails", value)} />
            <Toggle label="Dim panes without focus" checked={settings.dimPanes} onChange={(value) => update("dimPanes", value)} />
          </Group>
          <Group title="Terminal">
            <Choice
              label="Default profile"
              value={settings.defaultProfile ?? ""}
              options={[["", "First available"], ...profiles]}
              onChange={(value) => update("defaultProfile", value === "" ? null : value)}
            />
            <Toggle label="New tabs open in the current folder" checked={settings.newTabHere} onChange={(value) => update("newTabHere", value)} />
            <Choice label="Scrollback lines" value={settings.scrollback} options={same(SCROLLBACK_SIZES)} onChange={(value) => update("scrollback", value)} />
            <Toggle label="Click moves the cursor in the command line" checked={settings.clickMovesCursor} onChange={(value) => update("clickMovesCursor", value)} />
            <Toggle label="Copy on select" checked={settings.copyOnSelect} onChange={(value) => update("copyOnSelect", value)} />
            <Toggle label="Confirm multi-line paste" checked={settings.confirmMultilinePaste} onChange={(value) => update("confirmMultilinePaste", value)} />
            <Toggle label="Confirm before closing window" checked={settings.confirmClose} onChange={(value) => update("confirmClose", value)} />
          </Group>
          <Group title="Notifications">
            <Choice
              label="Notify when in another window"
              value={settings.notify}
              options={[["off", "never"], ["commands", "long commands"], ["all", "commands and Claude"]]}
              onChange={(value) => update("notify", value)}
            />
          </Group>
          <Group title="Diagnostics">
            <Toggle
              label="Debug log"
              title="Writes debug.log in the app data folder (suggestions, shell markers, Claude events, paste); turn on while reproducing a bug"
              checked={settings.debugLog}
              onChange={(value) => update("debugLog", value)}
            />
          </Group>
        </div>
        <button type="button" autoFocus onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
