import { describe, expect, it } from "vitest";
import { fenced, LeaseLost, MemoryState } from "../../src/index.ts";
import "./setup.ts";

describe("leases", () => {
  it("a second worker can't take a live lease, and a writer whose lease lapsed can't commit", async () => {
    const state = new MemoryState();
    const lease = await state.acquire("t", "a");
    await expect(state.acquire("t", "b")).rejects.toThrow(/running elsewhere/);
    const calls: string[] = [];
    const storage = fenced({ commit: async () => calls.push("commit") } as any, lease);
    await storage.commit([], () => {}, undefined as any);
    await lease.release();
    expect(() => storage.commit([], () => {}, undefined as any)).toThrow(LeaseLost);
    expect(calls).toEqual(["commit"]);
    await expect(state.acquire("t", "b")).resolves.toMatchObject({ token: 2 });
  });
});
