/** Line icons of the interface, drawn on a 16 × 16 grid. */
const PATHS = {
  terminal: "M3.5 4.5 7 8l-3.5 3.5M8.5 11.5h4",
  file: "M4 2h5l3 3v9H4zM9 2v3h3",
  folder: "M2 4h4l1.5 1.5H14V13H2z",
  splitRight: "M2.5 3h11v10h-11zM8 3v10",
  splitDown: "M2.5 3h11v10h-11zM2.5 8h11",
  maximize: "M6 3H3v3M10 3h3v3M6 13H3v-3M10 13h3v-3",
  undock: "M2.5 3h7v10h-7zM12 5l2 3-2 3",
  duplicate: "M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3",
  copy: "M5 3h6v2H5zM4 4H3v10h10V4h-1",
  up: "M8 13V3.5M4 7l4-4 4 4",
  close: "M4 4l8 8M12 4l-8 8",
  pencil: "M3 13l.6-2.8L11 2.8 13.2 5l-7.4 7.4z",
  plus: "M8 3v10M3 8h10",
  chevron: "M4.5 6.5 8 10l3.5-3.5",
  history: "M3 3v3.5h3.5M3.4 6.3A5.2 5.2 0 1 1 3 9M8 5.2V8l2 1.4",
  reopen: "M3 6h7a3.5 3.5 0 0 1 0 7H6M5.5 3.5 3 6l2.5 2.5",
  settings: "M2.5 5h5M11.5 5h2M2.5 11h2M8.5 11h5M9.5 3.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6M6.5 9.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6",
  claude: "M8 2v12M2.8 5l10.4 6M13.2 5 2.8 11",
  branch: "M4.5 5.5v5M4.5 2.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3M4.5 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3M11.5 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3M11.5 6.5c0 2.5-7 1.5-7 4",
  palette: "M8 2.5a5.5 5.5 0 1 0 0 11c1.3 0 1.2-1 .9-1.7-.4-.9.1-1.8 1.1-1.8h1.4c1.2 0 2.1-.9 2.1-2.2C13.5 4.9 11 2.5 8 2.5M5.3 7.4v.01M7.6 5.2v.01M10.4 5.9v.01",
  panes: "M2.5 3h11v10h-11zM6.5 3v10M2.5 6h4",
  bell: "M4 11.5V7.3a4 4 0 0 1 8 0v4.2l1 1H3zM6.8 14h2.4",
  keyboard: "M1.8 4.5h12.4v7H1.8zM4.3 7v.01M6.8 7v.01M9.3 7v.01M11.7 7v.01M5.5 9.3h5",
  wrench: "M13.3 4.4 11 6.7 9.3 5l2.3-2.3a3.4 3.4 0 0 0-4.4 4.4L2.5 11.8l1.7 1.7 4.7-4.7a3.4 3.4 0 0 0 4.4-4.4",
  attach: "M12.8 7.4 7.9 12.3a3 3 0 0 1-4.3-4.3l5.2-5.2a2 2 0 0 1 2.9 2.9l-5.2 5.1a1 1 0 0 1-1.4-1.4l4.6-4.6",
  open: "M9.5 2.5h4v4M13.5 2.5 8 8M7 3.5H3v9.5h9.5V9",
  changes: "M8 2.5v7M4.5 6h7M4.5 13h7",
  python: "M5.2 6.6V4.4c0-1.3 1.2-1.9 2.8-1.9s2.8.6 2.8 1.9v2.3c0 .8-.6 1.3-1.4 1.3H6.6c-.8 0-1.4.5-1.4 1.3v2.3c0 1.3 1.2 1.9 2.8 1.9s2.8-.6 2.8-1.9V9.4M8 5H4.3C3 5 2.5 6.4 2.5 8s.5 3 1.8 3h.9M8 11h3.7c1.3 0 1.8-1.4 1.8-3s-.5-3-1.8-3h-.9M7 3.9v.01M9 12.1v.01",
  node: "M8 1.8 13.4 5v6L8 14.2 2.6 11V5zM8 5.4v5.2M5.8 6.7l4.4 2.6M10.2 6.7 5.8 9.3",
  user: "M8 2.8a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8M3.4 13c.4-2.5 2.2-3.7 4.6-3.7s4.2 1.2 4.6 3.7",
  check: "M3.5 8.5l3 3 6-7",
  search: "M7 2.8a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 0 0 0-8.4M10.2 10.2l3 3",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16 }: Readonly<{ name: IconName; size?: number }>) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Shows `keys`, as in "Ctrl+Shift+T", each in its own key cap. */
export function Keys({ keys }: Readonly<{ keys: string }>) {
  return (
    <span className="keys">
      {keys.split(/\+(?=.)/).map((key) => (
        <kbd key={key}>{key}</kbd>
      ))}
    </span>
  );
}
