import type { CSSProperties } from "react";
import { readable } from "./color";
import { FIELDS, TEXT_CONTRAST } from "./theme-maker";
import { SWATCHES } from "./tab-state";
import { TERMINAL_COLORS, uiVariables, type TerminalColor, type Theme } from "./themes";

const ANSI = TERMINAL_COLORS.slice(TERMINAL_COLORS.indexOf("black"));
const LABELS = new Map(FIELDS.map(({ id, label }) => [id, label]));

/** Marks a part of the sample as painted with the color `id` of `FIELDS`. */
const paints = (id: string) => ({ "data-color": id, title: LABELS.get(id) });

/** The parts of the app painted with every color of `theme`, whatever theme is in use; a click on one reports its color. */
export function ThemeSample({ theme: { ui, terminal }, onPick }: Readonly<{ theme: Theme; onPick: (id: string) => void }>) {
  const ink = (name: TerminalColor, text: string) => (
    <span {...paints(`terminal.${name}`)} style={{ color: terminal[name] }}>
      {text}
    </span>
  );
  return (
    <div
      className="theme-sample"
      style={uiVariables(ui) as CSSProperties}
      aria-hidden="true"
      onClick={(event) => {
        const id = (event.target as Element).closest<HTMLElement>("[data-color]")?.dataset.color;
        if (id !== undefined) onPick(id);
      }}
    >
      <div className="sample-side" {...paints("ui.deep")}>
        <small {...paints("ui.muted")}>Tabs</small>
        <span className="sample-active" {...paints("ui.text")}>
          Active tab
        </span>
        <span className="sample-hover" {...paints("ui.hover")}>
          Under the mouse
        </span>
        <span className="sample-waiting" {...paints("ui.warning")}>
          Claude waits
        </span>
        <span className="sample-done" {...paints("ui.success")}>
          Claude finished
        </span>
        <span className="sample-failed" {...paints("ui.danger")}>
          Failed
        </span>
        <div className="sample-tabs">
          {SWATCHES.map(({ name }) => (
            <i key={name} {...paints(`ui.tab-${name.toLowerCase()}`)} style={{ background: `var(--tab-${name.toLowerCase()})` }} />
          ))}
        </div>
      </div>
      <pre {...paints("ui.bg")} style={{ background: terminal.background }}>
        <span {...paints("terminal.brightBlack")} style={{ background: terminal.brightBlack, color: readable(terminal.brightWhite, terminal.brightBlack, TEXT_CONTRAST) }}>
          &gt; your message to Claude{" "}
        </span>
        {"\n"}
        {ink("green", "❯")} {ink("foreground", "npm test")} {ink("magenta", "git:(main)")}
        {"\n"}
        {ink("green", "✓ 42 passed")} {ink("red", "✗ 1 failed")}
        {"\n"}
        {ink("yellow", "warning")} {ink("foreground", "port 3000 in use")}
        {"\n"}
        {ink("blue", "const")} {ink("foreground", "theme =")} {ink("cyan", '"mine"')}
        {"\n"}
        <span {...paints("terminal.selectionBackground")} style={{ background: terminal.selectionBackground, color: terminal.selectionForeground ?? terminal.foreground }}>
          selected text
        </span>{" "}
        <span {...paints("terminal.cursor")} style={{ background: terminal.cursor, color: terminal.cursorAccent }}>
          c
        </span>
        {ink("foreground", "ursor")}
        <span className="sample-ansi">
          {ANSI.map((name) => (
            <i key={name} {...paints(`terminal.${name}`)} style={{ background: terminal[name] }} />
          ))}
        </span>
      </pre>
      <div className="sample-menu" {...paints("ui.surface")}>
        <span {...paints("ui.text")}>Menu</span>
        <small {...paints("ui.muted")}>Ctrl+K</small>
        <b {...paints("ui.accent")}>Button</b>
      </div>
      <div className="sample-bar" {...paints("ui.deep")}>
        <span {...paints("ui.accent")}>main</span> Bash
      </div>
    </div>
  );
}
