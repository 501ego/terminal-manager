import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { logFailure } from "./app-log";
import { parseHex } from "./color";
import { ColorPicker } from "./color-picker";
import { NAME_MAX, nameProblem } from "./custom-themes";
import { Icon } from "./icons";
import { pictureColors, withPicture } from "./picture-colors";
import { Card, RowText } from "./settings-controls";
import { COLOR_GROUPS, TEXT_CONTRAST, chosenIn, choicesFrom, fieldContrast, hardToRead, highlightOf, intensityOf, pictureHighlights, sameTheme, withBackground, withContrast, withHighlight, withIntensity, type ColorField, type Part } from "./theme-maker";
import { ThemeSample } from "./theme-sample";
import type { Theme } from "./themes";

const PALETTE_NAMES = ["red", "yellow", "green", "cyan", "blue", "magenta"] as const;
/** What is open while the picker of the highlight of the quick part is; else the `id` of a color. */
const QUICK_HIGHLIGHT = "highlight";

/** One color: its code, how well it reads where it is a text, and its picker while it is open. */
function ColorRow({ theme, field, open, onToggle, onChange }: Readonly<{ theme: Theme; field: ColorField; open: boolean; onToggle: () => void; onChange: (color: string) => void }>) {
  const value = field.read(theme);
  const ratio = fieldContrast(theme, field);
  // The code while it is being typed, when it may not be a color yet.
  const [typed, setTyped] = useState<string | null>(null);
  const low = ratio !== null && ratio < TEXT_CONTRAST;
  return (
    <div className="color-row" role="group" aria-label={field.label}>
      <button type="button" className="color-dot" aria-label={`Choose ${field.label}`} aria-expanded={open} style={{ background: value }} onClick={onToggle} />
      <span onClick={onToggle}>{field.label}</span>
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
      {open && <ColorPicker label={field.label} value={value} onChange={onChange} />}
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

/** A bar for how intense the colors of a `part` of `theme` are together. `onChange` gets the value and returns the theme with it. */
function Intensity({ theme, part, label, onChange }: Readonly<{ theme: Theme; part: Part; label: string; onChange: (value: number) => Theme }>) {
  // Where the bar was left: the colors are rounded, so what they measure may be a step away.
  const [left, setLeft] = useState<{ theme: Theme; percent: number } | null>(null);
  const percent = left?.theme === theme ? left.percent : Math.round(intensityOf(theme, part) * 100);
  return (
    <label className="intensity">
      <small>Intensity</small>
      <input type="range" aria-label={`Intensity of the ${label}`} value={percent} onChange={(event) => setLeft({ percent: event.target.valueAsNumber, theme: onChange(event.target.valueAsNumber / 100) })} />
      <output>{percent}%</output>
    </label>
  );
}

/**
 * Edits the colors of `theme`: a sample where a click on a part opens its color, a quick part that changes many at once
 * (a theme to start from, a background, the highlight, a palette, a picture), and every color on its own. `from` is the
 * one it starts from, which is what "Original" goes back to; `onChange` gets each step.
 */
export function ThemeEditor({
  theme,
  from,
  themes,
  onChange,
  onApply,
  onSave,
  onCancel,
}: Readonly<{ theme: Theme; from: Theme; themes: readonly Theme[]; onChange: (theme: Theme) => void; onApply: () => void; onSave: () => void; onCancel: () => void }>) {
  const [base, setBase] = useState(from);
  const [picture, setPicture] = useState<readonly string[]>([]);
  const [pictureFailed, setPictureFailed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const past = useRef<{ theme: Theme; base: Theme; step: string }[]>([]);
  const errorId = useId();

  /** Changes made one after the other with the same `step`, as while a color is dragged, are undone together. */
  const change = (next: Theme, step: string, nextBase = base): void => {
    if (nextBase === base && sameTheme(next, theme)) return;
    if (past.current.at(-1)?.step !== step) past.current.push({ theme, base, step });
    setBase(nextBase);
    onChange(next);
  };
  /** The bar of a part starts from the colors before it was first moved, so that going down and up again loses none. */
  const intensity = (part: Part, label: string) => (
    <Intensity
      theme={theme}
      part={part}
      label={label}
      onChange={(value) => {
        const step = `intensity ${part}`;
        const last = past.current.at(-1);
        const next = withIntensity(last?.step === step ? last.theme : theme, part, value);
        change(next, step);
        // A step too small for the colors, which are rounded, still moves the bar.
        return sameTheme(next, theme) ? theme : next;
      }}
    />
  );
  const undo = (): void => {
    const last = past.current.pop();
    if (last === undefined) return;
    setBase(last.base);
    onChange(last.theme);
  };
  const toggle = (id: string): void => setOpen(id === open ? null : id);
  const pick = (id: string): void => {
    setOpenGroup(COLOR_GROUPS.find(({ fields }) => fields.some((field) => field.id === id))?.title ?? null);
    setOpen(id);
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
      <aside>
        <ThemeSample theme={theme} onPick={pick} />
        <p>
          {hard === 0 ? "Click a part to change its color" : `${hard === 1 ? "1 color is" : `${hard} colors are`} hard to read`}
          {hard > 0 && (
            <button type="button" className="plain-button" onClick={() => change(withContrast(theme), "contrast")}>
              Fix contrast
            </button>
          )}
        </p>
      </aside>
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
          <Quick label="Background" help="The texts change with it, so that they read">
            <span className="segments">
              {choices.backgrounds.map((background) => (
                <button key={background.id} type="button" aria-pressed={background === chosen.background} onClick={() => change(withBackground(theme, background, choices), `background ${background.id}`)}>
                  {background.label}
                </button>
              ))}
            </span>
            {intensity("background", "background")}
          </Quick>
          <Quick label="Text" help="How much it stands out from the background">
            {intensity("text", "text")}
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
              <button type="button" className="color-dot any" aria-label="Another highlight color" title="Another color" aria-pressed={chosen.highlight === undefined} aria-expanded={open === QUICK_HIGHLIGHT} onClick={() => toggle(QUICK_HIGHLIGHT)} />
            </span>
            {open === QUICK_HIGHLIGHT && <ColorPicker label="Highlight color" value={theme.ui.accent} onChange={(color) => change(withHighlight(theme, highlightOf(color), choices), "highlight")} />}
            {intensity("highlight", "highlight color")}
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
            {intensity("palette", "palette")}
          </Quick>
          <div className="set-row">
            <RowText label="From a picture" help={pictureFailed ? "That file is no picture the app can read" : "Takes the colors of a photo or a wallpaper"} />
            <label className="plain-button">
              <Icon name="attach" size={13} />
              Choose
              <input
                type="file"
                accept="image/*"
                aria-label="Choose a picture"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  // So that the same file can be chosen again.
                  event.target.value = "";
                  if (file !== undefined) usePicture(file);
                }}
              />
            </label>
          </div>
        </Card>
        <Card title="Every color">
          {COLOR_GROUPS.map(({ title, fields }) => (
            <div key={title} className="color-group">
              <button type="button" aria-expanded={title === openGroup} onClick={() => setOpenGroup(title === openGroup ? null : title)}>
                <Icon name="chevron" size={12} />
                {title}
                <span>{fields.map((field) => <i key={field.id} style={{ background: field.read(theme) }} />)}</span>
              </button>
              {title === openGroup &&
                fields.map((field) => <ColorRow key={field.id} theme={theme} field={field} open={field.id === open} onToggle={() => toggle(field.id)} onChange={(color) => change(field.write(theme, color), `color ${field.id}`)} />)}
            </div>
          ))}
        </Card>
      </div>
      <footer>
        <button type="button" className="plain-button" disabled={past.current.length === 0} onClick={undo}>
          Undo
        </button>
        <span />
        <button type="button" className="plain-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="plain-button" title="Saves the theme and keeps this open" disabled={problem !== null} onClick={onApply}>
          Apply
        </button>
        <button type="submit" className="plain-button primary" disabled={problem !== null}>
          Save
        </button>
      </footer>
    </form>
  );
}
