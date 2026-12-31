import { useState, type KeyboardEvent } from "react";
import { installedFonts } from "./installed-fonts";
import type { Profile } from "./tab-state";
import { FONT_FAMILIES, FONT_SIZES, SCROLLBACK_SIZES, SEPARATOR_STYLES, type Settings } from "./settings";
import { THEMES } from "./themes";

const CURSOR_STYLES: readonly Settings["cursorStyle"][] = ["block", "bar", "underline"];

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
        <label>
          Default profile
          <select
            value={settings.defaultProfile ?? ""}
            onChange={(event) => update("defaultProfile", event.target.value === "" ? null : event.target.value)}
          >
            <option value="">First available</option>
            {profiles.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Font family
          <select
            value={settings.fontFamily}
            onChange={(event) =>
              update("fontFamily", FONT_FAMILIES.find((family) => family === event.target.value) ?? settings.fontFamily)
            }
          >
            {fonts.map((family) => (
              <option key={family} value={family}>
                {family}
              </option>
            ))}
          </select>
        </label>
        <label>
          Font size
          <select value={settings.fontSize} onChange={(event) => update("fontSize", Number(event.target.value))}>
            {FONT_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>
        <label>
          Cursor style
          <select
            value={settings.cursorStyle}
            onChange={(event) =>
              update(
                "cursorStyle",
                CURSOR_STYLES.find((style) => style === event.target.value) ?? settings.cursorStyle,
              )
            }
          >
            {CURSOR_STYLES.map((style) => (
              <option key={style} value={style}>
                {style}
              </option>
            ))}
          </select>
        </label>
        <label>
          Cursor blink
          <input type="checkbox" checked={settings.cursorBlink} onChange={(event) => update("cursorBlink", event.target.checked)} />
        </label>
        <label>
          Scrollback lines
          <select value={settings.scrollback} onChange={(event) => update("scrollback", Number(event.target.value))}>
            {SCROLLBACK_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>
        <label>
          Copy on select
          <input type="checkbox" checked={settings.copyOnSelect} onChange={(event) => update("copyOnSelect", event.target.checked)} />
        </label>
        <label>
          Confirm multi-line paste
          <input type="checkbox"
            checked={settings.confirmMultilinePaste}
            onChange={(event) => update("confirmMultilinePaste", event.target.checked)}
          />
        </label>
        <label title="Writes debug.log in the app data folder (suggestions, shell markers, Claude events, paste); turn on while reproducing a bug">
          Debug log
          <input type="checkbox" checked={settings.debugLog} onChange={(event) => update("debugLog", event.target.checked)} />
        </label>
        <label>
          Confirm before closing window
          <input type="checkbox" checked={settings.confirmClose} onChange={(event) => update("confirmClose", event.target.checked)} />
        </label>
        <label>
          Command separators
          <select
            value={settings.commandSeparator}
            onChange={(event) =>
              update(
                "commandSeparator",
                SEPARATOR_STYLES.find((style) => style === event.target.value) ?? settings.commandSeparator,
              )
            }
          >
            {SEPARATOR_STYLES.map((style) => (
              <option key={style} value={style}>
                {style}
              </option>
            ))}
          </select>
        </label>
        <label>
          Theme
          <select
            value={settings.theme}
            onChange={(event) =>
              update("theme", THEMES.find((theme) => theme.id === event.target.value)?.id ?? settings.theme)
            }
          >
            {THEMES.map((theme) => (
              <option key={theme.id} value={theme.id}>
                {theme.label}
              </option>
            ))}
          </select>
        </label>
        <button type="button" autoFocus onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
