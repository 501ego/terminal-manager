import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { logFailure } from "./app-log";
import { parseHex } from "./color";
import { NAME_MAX, nameProblem } from "./custom-themes";
import { Icon } from "./icons";
import { pictureColors, withPicture } from "./picture-colors";
import { Card, RowText } from "./settings-controls";
import { COLOR_GROUPS, TEXT_CONTRAST, chosenIn, choicesFrom, fieldContrast, hardToRead, highlightOf, pictureHighlights, sameTheme, withBackground, withContrast, withHighlight, type ColorField } from "./theme-maker";
import { ThemeSample } from "./theme-sample";
import type { Theme } from "./themes";

const PALETTE_NAMES = ["red", "yellow", "green", "cyan", "blue", "magenta"] as const;

/** The color picker of the system, as a round button. */
function ColorPicker({ label, value, className = "color-picker", onChange }: Readonly<{ label: string; value: string; className?: string; onChange: (color: string) => void }>) {
  return <input type="color" className={className} aria-label={label} title={label} value={value.toLowerCase()} onChange={(event) => onChange(event.target.value.toUpperCase())} />;
}

/** One color: its picker, its code, and how well it reads where it is a text. */
function ColorRow({ theme, field, onChange }: Readonly<{ theme: Theme; field: ColorField; onChange: (color: string) => void }>) {
  const value = field.read(theme);
  const ratio = fieldContrast(theme, field);
  // The code while it is being typed, when it may not be a color yet.
  const [typed, setTyped] = useState<string | null>(null);
  const low = ratio !== null && ratio < TEXT_CONTRAST;
  return (
    <div className="color-row" role="group" aria-label={field.label}>
      <ColorPicker label={`${field.label}: choose`} value={value} onChange={onChange} />
      <span>{field.label}</span>
      {ratio !== null && (
        <small className={low ? "low" : undefined} title={`Contrast with its background${low ? `: hard to read under ${TEXT_CONTRAST}` : ""}`}>
          {low && "⚠ "}
          {ratio.toFixed(1)}
        </small>
      )}
      <input
        className="menu-input"
        aria-label={`${field.label}: code`}
        spellCheck={false}
        value={typed ?? value}
        onChange={(event) => {
          setTyped(event.target.value);
          const color = parseHex(event.target.value);
          if (color !== null) onChange(color);
        }}
        onBlur={() => setTyped(null)}
        onKeyDown={(event) => {
          // Enter ends the code; it does not save the theme.
          if (event.key === "Enter") event.preventDefault();
        }}
      />
    </div>
  );
}

/** A row of the quick part: its text, and its controls under it. */
function Quick({ label, help, children }: Readonly<{ label: string; help: string; children: ReactNode }>) {
  return (
    <div className="set-row stacked" role="group" aria-label={label}>
      <RowText label={label} help={help} />
      {children}
    </div>
  );
}

/**
 * Edits the colors of `theme`: a quick part that changes many at once (a theme to start from, a picture, the highlight,
 * a palette, a background) and then every color on its own. `from` is the one it starts from, which is what "Original"
 * goes back to; `onChange` gets each step.
 */
export function ThemeEditor({
  theme,
  from,
  themes,
  onChange,
  onSave,
  onCancel,
}: Readonly<{ theme: Theme; from: Theme; themes: readonly Theme[]; onChange: (theme: Theme) => void; onSave: () => void; onCancel: () => void }>) {
  const [base, setBase] = useState(from);
  const [picture, setPicture] = useState<readonly string[]>([]);
  const [pictureFailed, setPictureFailed] = useState(false);
  const past = useRef<{ theme: Theme; base: Theme; step: string }[]>([]);
  const errorId = useId();

  /** Changes made one after the other with the same `step`, as while a color is dragged, are undone together. */
  const change = (next: Theme, step: string, nextBase = base): void => {
    if (nextBase === base && sameTheme(next, theme)) return;
    if (past.current.at(-1)?.step !== step) past.current.push({ theme, base, step });
    setBase(nextBase);
    onChange(next);
  };
  const undo = (): void => {
    const last = past.current.pop();
    if (last === undefined) return;
    setBase(last.base);
    onChange(last.theme);
  };
  const usePicture = (file: File): void => {
    pictureColors(file)
      .then((found) => {
        setPicture(found.colors);
        setPictureFailed(false);
        change(withPicture(theme, found, choicesFrom(base, pictureHighlights(found.colors))), `picture ${file.name} ${file.lastModified}`);
      })
      .catch((error: unknown) => {
        logFailure("theme picture")(error);
        setPictureFailed(true);
      });
  };

  const choices = useMemo(() => choicesFrom(base, pictureHighlights(picture)), [base, picture]);
  const chosen = useMemo(() => ({ highlight: chosenIn(theme, choices.highlights), palette: chosenIn(theme, choices.palettes), background: chosenIn(theme, choices.backgrounds) }), [theme, choices]);
  const problem = nameProblem(
    theme.label,
    themes.filter(({ id }) => id !== theme.id),
  );
  const hard = hardToRead(theme).length;

  return (
    <form
      className="theme-editor"
      onSubmit={(event) => {
        event.preventDefault();
        if (problem === null) onSave();
      }}
    >
      <div className="set-page">
        <Card>
          <label className="set-row">
            <RowText label="Name" />
            <span className="set-field">
              <input className="menu-input" autoFocus maxLength={NAME_MAX} value={theme.label} aria-invalid={problem !== null} aria-describedby={errorId} onChange={(event) => change({ ...theme, label: event.target.value }, "name")} />
              <small id={errorId} role="alert">
                {problem}
              </small>
            </span>
          </label>
          <label className="set-row">
            <RowText label="Start from" help="Takes all its colors" />
            <select
              value={base.id}
              onChange={(event) => {
                const next = themes.find(({ id }) => id === event.target.value);
                if (next !== undefined) change({ ...next, id: theme.id, label: theme.label }, `base ${next.id}`, next);
              }}
            >
              {themes.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Quick label="From a picture" help={pictureFailed ? "That file is no picture the app can read" : "Takes the colors of a photo or a wallpaper"}>
            <span className="color-dots">
              <label className="plain-button">
                <Icon name="attach" size={13} />
                Choose a picture
                <input
                  type="file"
                  accept="image/*"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    // So that the same file can be chosen again.
                    event.target.value = "";
                    if (file !== undefined) usePicture(file);
                  }}
                />
              </label>
            </span>
          </Quick>
          <Quick label="Highlight color" help="Buttons, links, the cursor and what is chosen in a list">
            <span className="color-dots">
              {choices.highlights.map((highlight) => {
                const color = highlight.apply(theme).ui.accent;
                return (
                  <button
                    key={highlight.id}
                    type="button"
                    className="color-dot"
                    aria-label={highlight.label}
                    title={`${highlight.label}: ${color}`}
                    aria-pressed={highlight === chosen.highlight}
                    style={{ background: color }}
                    onClick={() => change(withHighlight(theme, highlight, choices), `highlight ${highlight.id}`)}
                  />
                );
              })}
              <ColorPicker
                label="Another highlight color"
                className={chosen.highlight === undefined ? "color-picker any chosen" : "color-picker any"}
                value={theme.ui.accent}
                onChange={(color) => change(withHighlight(theme, highlightOf(color), choices), "highlight")}
              />
            </span>
          </Quick>
          <Quick label="Palette" help="The colors of the terminal and of the tabs, from pale to strong">
            <span className="palettes">
              {choices.palettes.map((palette) => {
                const { terminal } = palette.apply(theme);
                return (
                  <button key={palette.id} type="button" aria-pressed={palette === chosen.palette} onClick={() => change(palette.apply(theme), `palette ${palette.id}`)}>
                    <span>{PALETTE_NAMES.map((name) => <i key={name} style={{ background: terminal[name] }} />)}</span>
                    {palette.label}
                  </button>
                );
              })}
            </span>
          </Quick>
          <Quick label="Background" help="With a hint of the highlight color; the texts change so that they read">
            <span className="segments">
              {choices.backgrounds.map((background) => (
                <button key={background.id} type="button" aria-pressed={background === chosen.background} onClick={() => change(withBackground(theme, background, choices), `background ${background.id}`)}>
                  {background.label}
                </button>
              ))}
            </span>
          </Quick>
        </Card>
        {COLOR_GROUPS.map(({ title, fields }) => (
          <Card key={title} title={title}>
            <div className="color-rows">
              {fields.map((field) => (
                <ColorRow key={field.label} theme={theme} field={field} onChange={(color) => change(field.write(theme, color), `color ${field.label}`)} />
              ))}
            </div>
          </Card>
        ))}
      </div>
      <aside>
        <ThemeSample theme={theme} />
        {hard > 0 && (
          <p className="theme-warning">
            {hard === 1 ? "1 color is" : `${hard} colors are`} hard to read
            <button type="button" className="plain-button" onClick={() => change(withContrast(theme), "contrast")}>
              Fix contrast
            </button>
          </p>
        )}
      </aside>
      <footer>
        <button type="button" className="plain-button" disabled={past.current.length === 0} onClick={undo}>
          Undo
        </button>
        <span />
        <button type="button" className="plain-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="plain-button primary" disabled={problem !== null}>
          Save theme
        </button>
      </footer>
    </form>
  );
}
