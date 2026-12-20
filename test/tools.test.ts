import { describe, expect, it } from "vitest";
import { clip, runTool } from "../lib/tools.js";
import type { Box } from "../lib/sandbox.js";

function box(files: Record<string, string>): Box {
  return {
    async run(command) {
      return { exitCode: 0, output: command, timedOut: false };
    },
    async start() {
      return "job_x";
    },
    async readFile(p) {
      return p in files ? new TextEncoder().encode(files[p]) : null;
    },
    async writeFile(p, c) {
      files[p] = typeof c === "string" ? c : new TextDecoder().decode(c);
    },
    async kill() {},
    async url(port) {
      return "u" + port;
    },
  };
}

describe("tools", () => {
  it("edit replaces exactly one match, or says why not", async () => {
    const files = { "a.txt": "one two two" };
    const ctx = { box: box(files) };
    expect((await runTool("edit", { path: "a.txt", old: "two", new: "2" }, ctx)).isError).toBe(true);
    expect((await runTool("edit", { path: "a.txt", old: "one", new: "1" }, ctx)).isError).toBeFalsy();
    expect(files["a.txt"]).toBe("1 two two");
    await runTool("edit", { path: "a.txt", old: "two", new: "2", replaceAll: true }, ctx);
    expect(files["a.txt"]).toBe("1 2 2");
  });

  it("read numbers lines and pages", async () => {
    const r = await runTool("read", { path: "f", offset: 2, limit: 1 }, { box: box({ f: "a\nb\nc" }) });
    expect(r.text).toContain("    2  b");
    expect(r.text).toContain("next offset 3");
  });

  it("job ids are checked before they reach a shell", async () => {
    const r = await runTool("job_status", { id: "job_1; rm -rf /" }, { box: box({}) });
    expect(r.isError).toBe(true);
  });

  it("send_file needs a chat", async () => {
    expect((await runTool("send_file", { path: "f" }, { box: box({ f: "x" }) })).isError).toBe(true);
  });

  it("an unknown tool lists the real ones", async () => {
    expect((await runTool("nope", {}, { box: box({}) })).text).toContain("bash");
  });

  it("clip keeps the head and the tail", () => {
    const s = clip("a".repeat(50) + "b".repeat(50), 20);
    expect(s.startsWith("aaaaaaaaaa")).toBe(true);
    expect(s.endsWith("bbbbbbbbbb")).toBe(true);
  });
});
