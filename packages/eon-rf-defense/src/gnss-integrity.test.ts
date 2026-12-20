// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { constellationDisagreement, detectSpoofing } from "./gnss-integrity.js";
import { DEFAULT_CONFIG, type GnssEpoch } from "./types.js";

function epoch(
  opts: {
    t_ms?: number;
    lat?: number;
    lon?: number;
    clock?: number;
    cn0?: number[];
    doppler?: number[];
    locked?: boolean;
  } = {},
): GnssEpoch {
  const cn0 = opts.cn0 ?? [48, 40, 44, 36, 42];
  const doppler = opts.doppler ?? [-3000, -1200, 400, 1800, 3100];
  return {
    t_ms: opts.t_ms ?? 0,
    observables: cn0.map((c, i) => ({
      prn: i + 1,
      constellation: "gps" as const,
      cn0_dbhz: c,
      elevation_deg: 45,
      doppler_hz: doppler[i % doppler.length]!,
      locked: opts.locked ?? true,
    })),
    fix: { lat_deg: opts.lat ?? 0, lon_deg: opts.lon ?? 0, alt_m: 0, speed_mps: 0, hdop: 1 },
    frontEnd: { agc_level: 0.4, noise_floor_dbm: -110 },
    clock_bias_ns: opts.clock ?? 0,
  };
}

const fired = (v: ReturnType<typeof detectSpoofing>) =>
  v.indicators.filter((i) => i.fired).map((i) => i.id);

describe("detectSpoofing", () => {
  it("is nominal for a diverse authentic sky", () => {
    const v = detectSpoofing(epoch(), null);
    expect(v.kind).toBe("spoofing");
    expect(v.severity).toBe("nominal");
    expect(v.confidence).toBe(0);
    expect(fired(v)).toEqual([]);
  });

  it("omits rate-based indicators without a previous epoch", () => {
    const ids = detectSpoofing(epoch(), null).indicators.map((i) => i.id);
    expect(ids).toEqual(["uniform_cn0", "doppler_collapse"]);
    const withPrev = detectSpoofing(epoch({ t_ms: 1000 }), epoch()).indicators.map((i) => i.id);
    expect(withPrev).toContain("position_jump");
    expect(withPrev).toContain("clock_discontinuity");
  });

  it("flags uniform strong C/N0 with collapsed Doppler as suspect", () => {
    const v = detectSpoofing(
      epoch({ cn0: [50, 50, 50, 50, 50], doppler: [100, 100, 100, 100, 100] }),
      null,
    );
    expect(fired(v)).toEqual(["uniform_cn0", "doppler_collapse"]);
    expect(v.confidence).toBeCloseTo(0.45);
    expect(v.severity).toBe("suspect");
  });

  it("does not flag uniform C/N0 with fewer than 4 locked channels", () => {
    const v = detectSpoofing(
      epoch({ cn0: [50, 50, 50], doppler: [100, 100, 100] }),
      null,
    );
    expect(fired(v)).toEqual([]);
  });

  it("ignores unlocked channels", () => {
    const v = detectSpoofing(
      epoch({ cn0: [50, 50, 50, 50, 50], doppler: [0, 0, 0, 0, 0], locked: false }),
      null,
    );
    expect(fired(v)).toEqual([]);
  });

  it("goes critical on teleport + clock jump + uniform signals", () => {
    const prev = epoch({ t_ms: 0 });
    const cur = epoch({
      t_ms: 1000,
      lat: 1,
      clock: DEFAULT_CONFIG.maxClockJump_ns * 10,
      cn0: [50, 50, 50, 50, 50],
    });
    const v = detectSpoofing(cur, prev);
    expect(fired(v)).toEqual(["uniform_cn0", "position_jump", "clock_discontinuity"]);
    expect(v.severity).toBe("critical");
    expect(v.confidence).toBeCloseTo(0.75);
  });

  it("does not flag a position change within the platform envelope", () => {
    const cur = epoch({ t_ms: 10_000, lat: 0.0001 });
    const v = detectSpoofing(cur, epoch({ t_ms: 0 }));
    expect(fired(v)).not.toContain("position_jump");
  });

  it("survives a zero or negative time delta without NaN/Infinity", () => {
    const v = detectSpoofing(epoch({ t_ms: 0, lat: 1 }), epoch({ t_ms: 0 }));
    expect(fired(v)).toContain("position_jump");
    expect(Number.isFinite(v.confidence)).toBe(true);
    const neg = detectSpoofing(epoch({ t_ms: 0, lat: 0.0001 }), epoch({ t_ms: 5000 }));
    expect(Number.isFinite(neg.confidence)).toBe(true);
  });

  it("honours a custom config clock limit", () => {
    const cfg = { ...DEFAULT_CONFIG, maxClockJump_ns: 10 };
    const v = detectSpoofing(epoch({ t_ms: 1000, clock: 50 }), epoch(), cfg);
    expect(fired(v)).toContain("clock_discontinuity");
  });
});

describe("constellationDisagreement", () => {
  it("reports zero separation for identical fixes", () => {
    const r = constellationDisagreement({ lat_deg: 10, lon_deg: 20 }, { lat_deg: 10, lon_deg: 20 });
    expect(r.separation_m).toBe(0);
    expect(r.breached).toBe(false);
  });

  it("breaches when fixes diverge beyond tolerance", () => {
    const r = constellationDisagreement({ lat_deg: 0, lon_deg: 0 }, { lat_deg: 0.1, lon_deg: 0 });
    expect(r.separation_m).toBeGreaterThan(DEFAULT_CONFIG.maxConstellationDisagreement_m);
    expect(r.breached).toBe(true);
  });

  it("respects a custom tolerance", () => {
    const a = { lat_deg: 0, lon_deg: 0 };
    const b = { lat_deg: 0.001, lon_deg: 0 };
    expect(constellationDisagreement(a, b, { ...DEFAULT_CONFIG, maxConstellationDisagreement_m: 1e6 }).breached).toBe(false);
    expect(constellationDisagreement(a, b, { ...DEFAULT_CONFIG, maxConstellationDisagreement_m: 1 }).breached).toBe(true);
  });
});
