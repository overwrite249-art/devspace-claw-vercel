// Runs against a real MongoDB only when MONGO_TEST_URI is set, e.g.
// MONGO_TEST_URI=mongodb://127.0.0.1:27017 npx vitest run test/memory.mongo.test.ts
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { _resetMemoryClient, forget, recall, remember } from "../lib/memory.js";

const uri = process.env.MONGO_TEST_URI;

describe.skipIf(!uri)("memory (MongoDB)", () => {
  beforeAll(() => {
    process.env.MONGODB_URI = uri;
    process.env.MEMORY_DB = "claw_test_" + Date.now();
    _resetMemoryClient();
  });
  afterAll(() => {
    delete process.env.MONGODB_URI;
  });

  it("seeds, saves, searches, updates and forgets", async () => {
    expect((await recall())[0].id).toBe("m_telegram_loop");
    const a = await remember({ text: "Likes solid blue (no purple) [test]", tags: ["prefs"] });
    expect((await recall({ query: "blue [test]" })).map((m) => m.id)).toEqual([a.id]);
    expect((await recall({ tag: "prefs" })).map((m) => m.id)).toEqual([a.id]);
    const b = await remember({ id: a.id, text: "Likes solid blue", pinned: true });
    expect(b.pinned).toBe(true);
    expect((b as any)._id).toBeUndefined();
    expect((await recall()).filter((m) => m.pinned).map((m) => m.id)).toEqual(expect.arrayContaining([a.id, "m_telegram_loop"]));
    expect(await forget(a.id)).toBe(true);
    expect((await recall({ query: "solid blue" }))).toEqual([]);
  });
});
