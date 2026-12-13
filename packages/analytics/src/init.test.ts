// © Infinitum Corporation®. All rights reserved.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ add: vi.fn(), init: vi.fn(), setUserId: vi.fn(), identify: vi.fn() }));
vi.mock("@amplitude/analytics-browser", () => sdk);

import { initEideticAmplitude } from "./index.js";

interface Plugin {
  type: string;
  execute: (event: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

describe("initEideticAmplitude", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("window", {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does nothing outside a browser", () => {
    vi.stubGlobal("window", undefined);
    initEideticAmplitude("purpose-desk");
    expect(sdk.add).not.toHaveBeenCalled();
    expect(sdk.init).not.toHaveBeenCalled();
  });

  it("starts once per tab, however often it is called", () => {
    initEideticAmplitude("purpose-desk");
    initEideticAmplitude("purpose-desk");
    initEideticAmplitude("review-desk");
    expect(sdk.add).toHaveBeenCalledTimes(1);
    expect(sdk.init).toHaveBeenCalledTimes(1);
  });

  it("adds the redaction step before the SDK starts, so no event can leave unredacted", async () => {
    initEideticAmplitude("review-desk");
    expect(sdk.add.mock.invocationCallOrder[0]).toBeLessThan(sdk.init.mock.invocationCallOrder[0]);
    const plugin = sdk.add.mock.calls[0][0] as Plugin;
    expect(plugin.type).toBe("enrichment");
    const sent = await plugin.execute({
      event_type: "[Amplitude] Page Viewed",
      user_id: "cid:alice",
      ip: "203.0.113.7",
      event_properties: { "[Amplitude] Page URL": "https://desk.example.com/?review=r1", subject: "Jane Doe" },
    });
    expect(sent).not.toHaveProperty("user_id");
    expect(sent).not.toHaveProperty("ip");
    expect(sent.event_properties).toEqual({ page_name: "review-desk", app: "eidetic" });
  });

  it("keeps click, form, network and IP capture off and never identifies the person", () => {
    initEideticAmplitude("purpose-desk");
    const [, options] = sdk.init.mock.calls[0] as [string, Record<string, unknown>];
    expect(options.autocapture).toEqual({
      attribution: false,
      fileDownloads: false,
      formInteractions: false,
      pageViews: true,
      sessions: true,
      elementInteractions: false,
      frustrationInteractions: false,
      networkTracking: false,
      webVitals: false,
      performanceTracking: false,
      pageUrlEnrichment: false,
    });
    expect(options.trackingOptions).toEqual({ ipAddress: false });
    expect(options.fetchRemoteConfig).toBe(false);
    expect(options.remoteConfig).toEqual({ fetchRemoteConfig: false });
    expect(options.enableDiagnostics).toBe(false);
    expect(sdk.setUserId).not.toHaveBeenCalled();
    expect(sdk.identify).not.toHaveBeenCalled();
  });
});
