import type { ReactNode } from "react";

export function Card({ title, children }: Readonly<{ title?: string; children: ReactNode }>) {
  return (
    <section className="set-card">
      {title !== undefined && <h3>{title}</h3>}
      <div>{children}</div>
    </section>
  );
}

export function RowText({ label, help }: Readonly<{ label: string; help?: string }>) {
  return (
    <span className="set-text">
      <span>{label}</span>
      {help !== undefined && <small>{help}</small>}
    </span>
  );
}

export function Switch({ label, help, checked, onChange }: Readonly<{ label: string; help?: string; checked: boolean; onChange: (checked: boolean) => void }>) {
  return (
    <label className="set-row">
      <RowText label={label} help={help} />
      <input type="checkbox" role="switch" className="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

type Options<T> = readonly (readonly [T, string])[];

/** A few options side by side. */
export function Segments<T extends string | number>({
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

export function Choice<T extends string | number>({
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
