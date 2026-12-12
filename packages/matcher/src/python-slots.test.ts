// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { runMediaPipeChild } from "./opencv-mediapipe.js";
import { PYTHON_CHILD_LIMIT, acquirePythonSlot, pythonSlotUsage, runPython } from "./opencv-zoo.js";

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe("Python child cap", () => {
  it("runs at most PYTHON_CHILD_LIMIT children at once and starts the rest in turn", async () => {
    // Node stands in for Python: each child waits a moment, then answers.
    const node = process.execPath;
    const sleepy = ["-e", "setTimeout(() => console.log('{\"ok\":1}'), 600)"];
    const total = PYTHON_CHILD_LIMIT + 2;
    const runs = Array.from({ length: total }, () => runMediaPipeChild(node, sleepy, "{}", 20_000));
    await settle();
    expect(pythonSlotUsage()).toEqual({ running: PYTHON_CHILD_LIMIT, waiting: 2 });
    await expect(Promise.all(runs)).resolves.toEqual(Array.from({ length: total }, () => ({ ok: 1 })));
    await settle();
    expect(pythonSlotUsage()).toEqual({ running: 0, waiting: 0 });
  }, 30_000);

  it("shares the cap between the MediaPipe check and OpenCV Zoo", async () => {
    const node = process.execPath;
    const held = await Promise.all(Array.from({ length: PYTHON_CHILD_LIMIT }, () => acquirePythonSlot()));
    let started = false;
    const zoo = runPython(node, "-e", "{}", 20_000).finally(() => { started = true; });
    await settle();
    expect(pythonSlotUsage()).toEqual({ running: PYTHON_CHILD_LIMIT, waiting: 1 });
    expect(started).toBe(false);
    held.forEach((release) => release());
    await zoo.catch(() => undefined);
    await settle();
    expect(pythonSlotUsage()).toEqual({ running: 0, waiting: 0 });
  }, 30_000);

  it("frees the slot when Python cannot start, and a second release frees nothing more", async () => {
    await expect(runMediaPipeChild("eidetic-no-such-python-binary", ["-c", "pass"], "{}", 5_000)).rejects.toBeTruthy();
    await settle();
    expect(pythonSlotUsage()).toEqual({ running: 0, waiting: 0 });
    const a = await acquirePythonSlot();
    const b = await acquirePythonSlot();
    a();
    a();
    expect(pythonSlotUsage().running).toBe(1);
    b();
    expect(pythonSlotUsage()).toEqual({ running: 0, waiting: 0 });
  }, 30_000);
});
