// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { detectJamming } from "./jamming.js";
import { DEFAULT_CONFIG, type GnssEpoch, type GnssObservable } from "./types.js";

function obs(n: number, cn0: number, locked = true): GnssObservable[] {
  return Array.from({ length: n }, (_, i) => ({
    prn: i + 1,
    constellation: "gps" as const,
    cn0_dbhz: cn0,
    elevation_deg: 45,
    doppler_hz: 0,
    locked,
  }));
}

function epoch(
  observables: GnssObservable[],
  agc = 0.4,
  noise = -110,
): GnssEpoch {
  return {
    t_ms: 0,
    observables,
    fix: { lat_deg: 0, lon_deg: 0, alt_m: 0, speed_mps: 0, hdop: 1 },
    frontEnd: { agc_level: agc, noise_floor_dbm: noise },
    clock_bias_ns: 0,
  };
}

const fired = (v: ReturnType<typeof detectJamming>) =>
  v.indicators.filter((i) => i.fired).map((i) => i.id);

describe("detectJamming edge cases", () => {
  it("is nominal with zero confidence on a healthy epoch", () => {
    const v = detectJamming(epoch(obs(8, 44)), null);
    expect(v.kind).toBe("jamming");
    expect(v.severity).toBe("nominal");
    expect(v.confidence).toBe(0);
    expect(fired(v)).toEqual([]);
  });

  it("omits the lock_loss indicator when there is no previous epoch", () => {
    const v = detectJamming(epoch(obs(8, 44)), null);
    expect(v.indicators.map((i) => i.id)).toEqual([
      "agc_saturation",
      "noise_floor_rise",
      "cn0_collapse",
    ]);
  });

  it("treats zero locked channels as a C/N0 collapse", () => {
    const v = detectJamming(epoch(obs(6, 45, false)), null);
    expect(fired(v)).toEqual(["cn0_collapse"]);
    expect(v.confidence).toBeCloseTo(0.25, 12);
    expect(v.severity).toBe("nominal");
  });

  it("fires AGC saturation exactly at the threshold, not just below", () => {
    const at = detectJamming(epoch(obs(8, 44), DEFAULT_CONFIG.agcSaturation), null);
    const below = detectJamming(epoch(obs(8, 44), DEFAULT_CONFIG.agcSaturation - 0.01), null);
    expect(fired(at)).toEqual(["agc_saturation"]);
    expect(fired(below)).toEqual([]);
  });

  it("requires the noise floor to strictly exceed the alarm level", () => {
    const eq = detectJamming(epoch(obs(8, 44), 0.4, DEFAULT_CONFIG.noiseFloorAlarm_dbm), null);
    const above = detectJamming(epoch(obs(8, 44), 0.4, DEFAULT_CONFIG.noiseFloorAlarm_dbm + 1), null);
    expect(fired(eq)).toEqual([]);
    expect(fired(above)).toEqual(["noise_floor_rise"]);
  });

  it("maps confidence to suspect at 0.3 and critical at 0.6", () => {
    const suspect = detectJamming(epoch(obs(8, 44), 0.95), null);
    expect(suspect.confidence).toBeCloseTo(0.3, 12);
    expect(suspect.severity).toBe("suspect");

    const critical = detectJamming(epoch(obs(8, 20), 0.95, -80), null);
    expect(critical.confidence).toBeCloseTo(0.85, 12);
    expect(critical.severity).toBe("critical");
  });

  it("detects lock loss only when >=4 were locked and half or more are gone", () => {
    const prev = epoch(obs(8, 44));
    const halved = detectJamming(epoch(obs(4, 44)), prev);
    expect(fired(halved)).toEqual(["lock_loss"]);
    expect(halved.confidence).toBeCloseTo(0.15, 12);

    const mild = detectJamming(epoch(obs(5, 44)), prev);
    expect(fired(mild)).toEqual([]);

    const fewBefore = detectJamming(epoch(obs(1, 44)), epoch(obs(3, 44)));
    expect(fired(fewBefore)).toEqual([]);
  });

  it("honours a custom config", () => {
    const v = detectJamming(epoch(obs(8, 35)), null, { ...DEFAULT_CONFIG, jamCn0Floor_dbhz: 40 });
    expect(fired(v)).toEqual(["cn0_collapse"]);
  });

  it("caps confidence at 1 with every indicator firing", () => {
    const v = detectJamming(epoch(obs(2, 10), 1, -60), epoch(obs(8, 44)));
    expect(v.confidence).toBeCloseTo(1, 12);
    expect(v.severity).toBe("critical");
  });
});
