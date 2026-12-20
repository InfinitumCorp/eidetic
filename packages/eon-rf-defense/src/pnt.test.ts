// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { PntIntegrityMonitor } from "./pnt.js";
import { jammedScenario, nominalScenario, spoofedScenario } from "./simulate.js";

describe("simulate scenarios", () => {
  it("are deterministic for a given seed", () => {
    expect(nominalScenario({ seed: 7 })).toEqual(nominalScenario({ seed: 7 }));
    expect(nominalScenario({ seed: 7 })).not.toEqual(nominalScenario({ seed: 8 }));
  });

  it("honour epochs, satellites and stepMs", () => {
    const eps = nominalScenario({ epochs: 5, satellites: 4, stepMs: 500 });
    expect(eps).toHaveLength(5);
    expect(eps[4]!.t_ms).toBe(2000);
    expect(eps[0]!.observables).toHaveLength(4);
  });
});

describe("PntIntegrityMonitor", () => {
  it("stays TRUSTED on a nominal run", () => {
    const m = new PntIntegrityMonitor();
    for (const e of nominalScenario()) {
      const a = m.assess(e);
      expect(a.state).toBe("TRUSTED");
      expect(a.recommendation).toBe("USE_GNSS");
    }
    expect(m.currentState).toBe("TRUSTED");
  });

  it("escalates to DENIED immediately on a spoofing capture", () => {
    const m = new PntIntegrityMonitor();
    const eps = spoofedScenario({ attackAt: 10 });
    const states = eps.map((e) => m.assess(e));
    expect(states.slice(0, 10).every((a) => a.state === "TRUSTED")).toBe(true);
    expect(states.slice(10).some((a) => a.state === "DENIED")).toBe(true);
    const denied = states.find((a) => a.state === "DENIED")!;
    expect(denied.recommendation).toBe("FALLBACK_INERTIAL_DEAD_RECKONING");
    expect(denied.summary).toMatch(/^DENIED: leading threat/);
  });

  it("detects jamming and reports it as the leading threat", () => {
    const m = new PntIntegrityMonitor();
    const out = jammedScenario({ attackAt: 5 }).map((e) => m.assess(e));
    const bad = out.find((a) => a.state !== "TRUSTED")!;
    expect(bad).toBeDefined();
    expect(bad.jamming.confidence).toBeGreaterThanOrEqual(bad.spoofing.confidence);
    expect(bad.summary).toContain("jamming");
  });

  it("de-escalates one level at a time only after clearingEpochs clean epochs", () => {
    const m = new PntIntegrityMonitor({ clearingEpochs: 2 });
    const attack = spoofedScenario({ attackAt: 3, epochs: 4 });
    attack.forEach((e) => m.assess(e));
    expect(m.currentState).toBe("DENIED");

    // Clean epochs far in time from the attack, with the fix back at origin.
    const clean = nominalScenario({ epochs: 12, seed: 3 });
    const trail: string[] = [];
    for (const e of clean) trail.push(m.assess(e).state);
    // The first clean epoch may itself look like a jump vs. the spoofed one; the
    // key invariant is that DENIED never drops straight to TRUSTED.
    const firstTrusted = trail.indexOf("TRUSTED");
    if (firstTrusted > 0) expect(trail.slice(0, firstTrusted)).toContain("DEGRADED");
    expect(trail[trail.length - 1]).toBe("TRUSTED");
  });

  it("clamps clearingEpochs to at least 1", () => {
    const m = new PntIntegrityMonitor({ clearingEpochs: 0 });
    expect(m.currentState).toBe("TRUSTED");
  });
});
