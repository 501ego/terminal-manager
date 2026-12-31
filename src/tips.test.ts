import { expect, test } from "vitest";
import { tipPlace } from "./tips";

const box = (left: number, top: number) => ({ left, top, right: left + 100, bottom: top + 20 });

test("a tip goes above, or below when the top of the window is near", () => {
  expect(tipPlace(box(20, 400), 1000, 600)).toMatchObject({ bottom: 206 });
  expect(tipPlace(box(20, 10), 1000, 600)).toMatchObject({ top: 36 });
});

test("a tip grows towards the wider side and never past the window", () => {
  expect(tipPlace(box(20, 400), 1000, 600)).toMatchObject({ left: 20, maxWidth: 972 });
  expect(tipPlace(box(880, 400), 1000, 600)).toMatchObject({ right: 20, maxWidth: 972 });
});
