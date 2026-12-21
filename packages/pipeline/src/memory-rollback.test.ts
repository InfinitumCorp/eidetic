import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "./memory.js";

describe("MemoryDatabase transaction rollback", () => {
  it("restores very large tables without overflowing the call stack", async () => {
    const db = new MemoryDatabase();
    const size = 300_000;
    for (let i = 0; i < size; i += 1) db.auditEntries.push({ seq: i } as never);

    await expect(
      db.transaction(async () => {
        db.auditEntries.length = 0;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(db.auditEntries).toHaveLength(size);
    expect((db.auditEntries[size - 1] as unknown as { seq: number }).seq).toBe(size - 1);
  });
});
