import type { CSSProperties } from "react";
import { SWATCHES, tabPaint } from "./tab-state";
import { TERMINAL_COLORS, uiVariables, type TerminalColor, type Theme } from "./themes";

const ANSI = TERMINAL_COLORS.slice(TERMINAL_COLORS.indexOf("black"));

/** The parts of the app painted with every color of `theme`, whatever theme is in use. */
export function ThemeSample({ theme: { ui, terminal } }: Readonly<{ theme: Theme }>) {
  const ink = (name: TerminalColor, text: string) => <span style={{ color: terminal[name] }}>{text}</span>;
  return (
    <div className="theme-sample" style={uiVariables(ui) as CSSProperties} aria-hidden="true">
      <div className="sample-side">
        <small>Tabs</small>
        <span className="sample-active">Active tab</span>
        <span className="sample-hover">Under the mouse</span>
        <span className="sample-waiting">Claude waits</span>
        <span className="sample-done">Claude finished</span>
        <span className="sample-failed">Failed</span>
        <div className="sample-tabs">
          {SWATCHES.map(({ hex }) => (
            <i key={hex} style={{ background: tabPaint(hex) }} />
          ))}
        </div>
      </div>
      <pre style={{ background: terminal.background, color: terminal.foreground }}>
        {ink("brightBlack", "~/app")} {ink("magenta", "git:(main)")}
        {"\n"}
        {ink("green", "❯")} npm test{"\n"}
        {ink("green", "✓ 42 passed")} {ink("red", "✗ 1 failed")}
        {"\n"}
        {ink("yellow", "warning")} port 3000 in use{"\n"}
        {ink("blue", "const")} theme = {ink("cyan", '"mine"')};{"\n"}
        <span style={{ background: terminal.selectionBackground, color: terminal.selectionForeground }}>selected text</span>{" "}
        <span style={{ background: terminal.cursor, color: terminal.cursorAccent }}>c</span>ursor
        <span className="sample-ansi">
          {ANSI.map((name) => (
            <i key={name} style={{ background: terminal[name] }} />
          ))}
        </span>
      </pre>
      <div className="sample-menu">
        <span>
          Menu <small>Ctrl+K</small>
        </span>
        <b>Button</b>
      </div>
      <div className="sample-bar">
        <span>main</span> Bash
      </div>
    </div>
  );
}
