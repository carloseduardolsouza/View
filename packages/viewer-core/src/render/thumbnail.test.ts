import { expect, it } from "vitest";
import { cacheBytes, windowToBytes } from "./cornerstone-adapter";

it("maps the 1st..99th percentile range to 0..255 and ignores outliers", () => {
  const v = Array.from({ length: 1000 }, (_, i) => -1000 + i); // -1000..-1
  v[0] = -3000; // air outlier must not crush the contrast
  const b = windowToBytes(v, false);
  expect(b[500]).toBeGreaterThan(100);
  expect(b[500]).toBeLessThan(160);
  expect(b[999]).toBe(255);
  expect(windowToBytes(v, true)[999]).toBe(0);
});
it("a flat image does not divide by zero", () => {
  expect(Array.from(windowToBytes([5, 5, 5], false))).toEqual([0, 0, 0]);
});
it("non-finite samples do not poison the window", () => {
  const v = Array.from({ length: 1000 }, (_, i) => i);
  v[10] = NaN;
  const b = windowToBytes(v, false);
  expect(b[999]).toBe(255);
  expect(b[500]).toBeGreaterThan(100);
});
it("cache ceiling follows device memory, within 256 MiB..1 GiB", () => {
  const MiB = 1024 * 1024;
  expect(cacheBytes(1)).toBe(256 * MiB);
  expect(cacheBytes(4)).toBe(819 * MiB);
  expect(cacheBytes(8)).toBe(1024 * MiB);
  expect(cacheBytes(undefined)).toBe(768 * MiB);
});
