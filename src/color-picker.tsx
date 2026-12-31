import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { fromHsv, toHsv, type Hsv } from "./color";

const KEY_STEP = 0.02;
const ARROWS: Record<string, readonly [right: number, up: number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
const within = (value: number): number => Math.min(1, Math.max(0, value));

/** Chooses a color by moving a point: on a square how strong and light it is, and on a bar its hue. */
export function ColorPicker({ label, value, onChange }: Readonly<{ label: string; value: string; onChange: (color: string) => void }>) {
  const [own, setOwn] = useState<Hsv>(() => toHsv(value));
  // A grey has no hue: the one chosen last stays while its color is still this one.
  const [hue, strength, light] = fromHsv(own) === value ? own : toHsv(value);
  const pickerRef = useRef<HTMLDivElement>(null);
  useEffect(() => pickerRef.current?.scrollIntoView({ block: "nearest" }), []);
  const choose = (next: Hsv): void => {
    setOwn(next);
    onChange(fromHsv(next));
  };
  const drag = (event: PointerEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect();
    choose([hue, within((event.clientX - box.left) / box.width), within(1 - (event.clientY - box.top) / box.height)]);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const arrow = ARROWS[event.key];
    if (arrow === undefined) return;
    event.preventDefault();
    choose([hue, within(strength + arrow[0] * KEY_STEP), within(light + arrow[1] * KEY_STEP)]);
  };
  return (
    <div ref={pickerRef} className="color-picker">
      <div
        className="picker-square"
        role="slider"
        tabIndex={0}
        aria-label={`${label}: strength and light`}
        aria-valuenow={Math.round(strength * 100)}
        aria-valuetext={value}
        style={{ backgroundColor: `hsl(${hue} 100% 50%)` }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          drag(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) drag(event);
        }}
        onKeyDown={onKeyDown}
      >
        <i style={{ left: `${strength * 100}%`, top: `${(1 - light) * 100}%`, background: value }} />
      </div>
      <input type="range" className="picker-hue" aria-label={`${label}: hue`} min={0} max={359} value={Math.round(hue) % 360} onChange={(event) => choose([event.target.valueAsNumber, strength, light])} />
    </div>
  );
}
