import { useState } from "react";
import { allThemes, isCustom } from "./custom-themes";
import { Icon } from "./icons";
import type { Settings } from "./settings";
import type { Theme } from "./themes";

const FILTERS = [
  ["all", "All"],
  ["dark", "Dark"],
  ["light", "Light"],
  ["mine", "Mine"],
] as const;
type Filter = (typeof FILTERS)[number][0];

/** A theme as a small terminal painted with its own colors. */
function ThemeTile({
  theme,
  current,
  onChoose,
  onEdit,
  onDelete,
}: Readonly<{ theme: Theme; current: boolean; onChoose: () => void; onEdit: () => void; onDelete: () => void }>) {
  const { label, ui, terminal } = theme;
  const editLabel = isCustom(theme) ? `Edit ${label}` : `Make a theme from ${label}`;
  return (
    <div className="theme-tile">
      <button type="button" className="theme" aria-pressed={current} onClick={onChoose}>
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
        <span className="theme-name">{label}</span>
      </button>
      <span className="theme-actions">
        <button type="button" className="ib" aria-label={editLabel} title={editLabel} onClick={onEdit}>
          <Icon name="pencil" size={13} />
        </button>
        {isCustom(theme) && (
          <button type="button" className="ib" aria-label={`Delete ${label}`} title={`Delete ${label}`} onClick={onDelete}>
            <Icon name="close" size={13} />
          </button>
        )}
      </span>
    </div>
  );
}

/** The themes to choose from, the dark ones apart from the light ones, and the way to make one. */
export function ThemeGallery({
  settings,
  onChoose,
  onNew,
  onEdit,
  onDelete,
}: Readonly<{ settings: Settings; onChoose: (theme: Theme) => void; onNew: () => void; onEdit: (theme: Theme) => void; onDelete: (theme: Theme) => void }>) {
  const [filter, setFilter] = useState<Filter>("all");
  const shown = allThemes(settings).filter((theme) => filter === "all" || (filter === "mine" ? isCustom(theme) : theme.scheme === filter));
  const groups = [
    { scheme: "dark", title: settings.followSystem ? "Dark mode" : "Dark", chosen: settings.theme },
    { scheme: "light", title: settings.followSystem ? "Light mode" : "Light", chosen: settings.followSystem ? settings.lightTheme : settings.theme },
  ] as const;
  return (
    <section className="theme-gallery" aria-label="Themes">
      <div className="gallery-bar">
        <span className="segments" role="group" aria-label="Themes shown">
          {FILTERS.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={id === filter} onClick={() => setFilter(id)}>
              {label}
            </button>
          ))}
        </span>
        <button type="button" className="plain-button" onClick={onNew}>
          <Icon name="plus" size={13} />
          New theme
        </button>
      </div>
      {shown.length === 0 && <p>You have no themes yet. A new one starts from the theme in use.</p>}
      {groups.map(({ scheme, title, chosen }) => {
        const themes = shown.filter((theme) => theme.scheme === scheme);
        if (themes.length === 0) return null;
        return (
          <div key={scheme} role="group" aria-label={title}>
            <h3>{title}</h3>
            <div className="themes">
              {themes.map((theme) => (
                <ThemeTile key={theme.id} theme={theme} current={theme.id === chosen} onChoose={() => onChoose(theme)} onEdit={() => onEdit(theme)} onDelete={() => onDelete(theme)} />
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}
