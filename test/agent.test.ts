import { beforeEach, describe, expect, it } from "vitest";
import { closeCalls, enqueue, processChat, requestStop, trimHistory, type Deps } from "../lib/agent.js";
import { _resetMemory, kv } from "../lib/kv.js";
import type { Model, Reply, Turn } from "../lib/model.js";
import type { Box } from "../lib/sandbox.js";

function fakeBox(files: Record<string, string> = {}): Box & { ran: string[] } {
  const ran: string[] = [];
  return {
    ran,
    async run(command) {
      ran.push(command);
      return { exitCode: 0, output: "out:" + command, timedOut: false };
    },
    async start() {
      return "job_1";
    },
    async readFile(path) {
      return path in files ? new TextEncoder().encode(files[path]) : null;
    },
    async writeFile(path, content) {
      files[path] = typeof content === "string" ? content : new TextDecoder().decode(content);
    },
    async kill() {},
    async url(port) {
      return `https://sb-${port}.example`;
    },
  };
}

function scripted(replies: Reply[], seen: Turn[][] = [], system: string[] = []): Model {
  return {
    async complete(sys, turns) {
      seen.push(structuredClone(turns));
      system.push(sys);
      return replies.shift() ?? { text: "out of script", calls: [] };
    },
  };
}

function deps(model: Model, box: Box, sent: string[], extra: Partial<Deps> = {}): Deps {
  return {
    model,
    box,
    send: async (_c, t) => void sent.push(t),
    typing: async () => {},
    sendFile: async () => {},
    continueLater: async () => {},
    showTools: true,
    ...extra,
  };
}

beforeEach(() => {
  _resetMemory();
  delete process.env.KV_REST_API_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
});

describe("processChat", () => {
  it("runs tools until the model answers, and keeps the conversation", async () => {
    const seen: Turn[][] = [];
    const system: string[] = [];
    const box = fakeBox({ "/vercel/sandbox/MEMORY.md": "the user likes Go" });
    const model = scripted(
      [
        { text: "", calls: [{ id: "c1", name: "bash", arguments: { command: "ls" } }] },
        { text: "two files", calls: [] },
      ],
      seen,
      system,
    );
    const sent: string[] = [];
    await enqueue(1, "what is here?");
    expect(await processChat(1, deps(model, box, sent))).toBe("answered");
    expect(box.ran).toEqual(["ls"]);
    expect(sent).toEqual(["🔧 bash: ls", "two files"]);
    expect(system[0]).toContain("the user likes Go");
    const last = seen[1][seen[1].length - 1];
    expect(last).toMatchObject({ role: "tool", callId: "c1" });
    expect((last as { text: string }).text).toContain("out:ls");

    // The next message sees the earlier conversation.
    await enqueue(1, "thanks");
    await processChat(1, deps(scripted([{ text: "sure", calls: [] }], seen), box, sent));
    expect(seen[2].map((t) => t.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
  });

  it("hands over to the next run when the budget is spent, and that run goes on", async () => {
    let t = 0;
    const call: Reply = { text: "", calls: [{ id: "c", name: "bash", arguments: { command: "make" } }] };
    const sent: string[] = [];
    let handed = 0;
    const box = fakeBox();
    const d = deps(scripted([call, call]), box, sent, { now: () => (t += 1000), budgetMs: 2500, continueLater: async () => void handed++ });
    await enqueue(7, "build it");
    expect(await processChat(7, d)).toBe("handed-over");
    expect(handed).toBe(1);
    expect(await kv.get("lock:7")).toBeNull();
    const seen: Turn[][] = [];
    expect(await processChat(7, deps(scripted([{ text: "built", calls: [] }], seen), box, sent))).toBe("answered");
    // The second run continued the same conversation without a new user turn.
    expect(seen[0].filter((x) => x.role === "user")).toHaveLength(1);
    expect(sent.at(-1)).toBe("built");
  });

  it("is busy while another run holds the chat, and stops when asked", async () => {
    await kv.claim("lock:3", "other", 60);
    await enqueue(3, "hi");
    expect(await processChat(3, deps(scripted([]), fakeBox(), []))).toBe("busy");
    expect(await requestStop(3)).toBe(true);
    await kv.del("lock:3");
    const sent: string[] = [];
    // A stop asked before this run started is cleared, not obeyed.
    expect(await processChat(3, deps(scripted([{ text: "hello", calls: [] }]), fakeBox(), sent))).toBe("answered");
    expect(sent).toEqual(["hello"]);
  });

  it("tells the user when the model fails", async () => {
    const sent: string[] = [];
    const model: Model = { complete: async () => Promise.reject(new Error("HTTP 401: bad key")) };
    await enqueue(4, "hi");
    expect(await processChat(4, deps(model, fakeBox(), sent))).toBe("failed");
    expect(sent[0]).toContain("bad key");
  });
});

describe("history", () => {
  it("answers dangling calls and trims old tool output", () => {
    const turns: Turn[] = [
      { role: "user", text: "x" },
      { role: "assistant", text: "", calls: [{ id: "a", name: "bash", arguments: {} }, { id: "b", name: "bash", arguments: {} }] },
      { role: "tool", callId: "a", name: "bash", text: "y".repeat(5000) },
    ];
    const closed = closeCalls(turns);
    expect(closed).toHaveLength(4);
    expect(closed[3]).toMatchObject({ callId: "b", isError: true });
    const kept = trimHistory(closed);
    expect((kept[2] as { text: string }).text.length).toBeLessThan(1700);
  });
});
