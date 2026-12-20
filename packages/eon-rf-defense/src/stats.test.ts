// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { clamp01, haversineMeters, mean, stddev } from "./stats.js";

describe("stats helpers", () => {
  it("mean of empty input is 0, otherwise the arithmetic mean", () => {
    expect(mean([])).toBe(0);
    expect(mean([5])).toBe(5);
    expect(mean([1, 2, 3, 4])).toBe(2.5);
    expect(mean([-2, 2])).toBe(0);
  });

  it("stddev is the sample (n-1) deviation and 0 for fewer than two samples", () => {
    expect(stddev([])).toBe(0);
    expect(stddev([7])).toBe(0);
    expect(stddev([3, 3, 3])).toBe(0);
    expect(stddev([1, 3])).toBeCloseTo(Math.SQRT2, 12);
    expect(stddev([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(Math.sqrt(32 / 7), 12);
  });

  it("clamp01 clamps to [0,1] and keeps in-range values and bounds", () => {
    expect(clamp01(-0.5)).toBe(0);
    expect(clamp01(1.5)).toBe(1);
    expect(clamp01(0)).toBe(0);
    expect(clamp01(1)).toBe(1);
    expect(clamp01(0.25)).toBe(0.25);
    expect(clamp01(-Infinity)).toBe(0);
    expect(clamp01(Infinity)).toBe(1);
  });

  it("haversineMeters is 0 for identical points and symmetric", () => {
    expect(haversineMeters(10, 20, 10, 20)).toBe(0);
    const ab = haversineMeters(51.5, -0.12, 48.85, 2.35);
    const ba = haversineMeters(48.85, 2.35, 51.5, -0.12);
    expect(ab).toBeCloseTo(ba, 6);
    // London -> Paris is roughly 343 km.
    expect(ab / 1000).toBeGreaterThan(335);
    expect(ab / 1000).toBeLessThan(350);
  });

  it("haversineMeters: one degree of latitude is ~111.19 km and antipodes are half the circumference", () => {
    expect(haversineMeters(0, 0, 1, 0)).toBeCloseTo(111_194.9, 0);
    expect(haversineMeters(0, 0, 0, 180)).toBeCloseTo(Math.PI * 6_371_000, 3);
    // Antimeridian wrap: 179E -> 179W is 2 degrees of longitude at the equator.
    expect(haversineMeters(0, 179, 0, -179)).toBeCloseTo(2 * 111_194.9, 0);
  });
});
