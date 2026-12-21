import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRIDGE_TOOLS, take, withInbox } from "../lib/bridge.js";
import { _resetMemory } from "../lib/kv.js";
import { agentName, registry, touch } from "../lib/agents.js";

let queue: any[] = [];
const sent: { method: string; body: any }[] = [];

beforeEach(() => {
  _resetMemory();
  queue = [];
  sent.length = 0;
  for (const k of ["AGENT_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AGENT_BASE_URL", "AGENT_MODE", "MONGODB_URI"]) delete process.env[k];
  process.env.TELEGRAM_BOT_TOKEN = "123:abc";
  process.env.TELEGRAM_ALLOWED_USERS = "42";
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const method = String(url).split("/").pop()!;
    const body = init?.body ? JSON.parse(init.body) : {};
    sent.push({ method, body });
    if (method === "getUpdates") {
      if (body.offset) queue = queue.filter((u) => u.update_id >= body.offset);
      return new Response(JSON.stringify({ ok: true, result: queue }));
    }
    return new Response(JSON.stringify({ ok: true, result: {} }));
  });
});
afterEach(() => vi.unstubAllGlobals());

let nextId = 1;
function arrive(text: string) {
  const id = nextId++;
  queue.push({ update_id: id, message: { message_id: id, date: 1797780000, from: { id: 42, username: "me" }, chat: { id: 42, type: "private" }, text } });
}
const tool = (name: string) => BRIDGE_TOOLS.find((t) => t.name === name)!;
const said = () => sent.filter((s) => s.method === "sendMessage").map((s) => s.body.text);

describe("several agents", () => {
  it("names agents from ?agent= or X-Agent, else claw", () => {
    expect(agentName(new Request("https://x/api/mcp?agent=Helper"))).toBe("Helper");
    expect(agentName(new Request("https://x/api/mcp", { headers: { "x-agent": "@coder!" } }))).toBe("coder");
    expect(agentName(new Request("https://x/api/mcp"))).toBe("claw");
  });

  it("makes the first agent main; the user's messages go to it, «name, ...» to that agent", async () => {
    await touch("claw");
    await touch("helper");
    expect((await registry()).main).toBe("claw");
    arrive("hi all");
    arrive("helper, build the site");
    arrive("@helper and add tests");
    arrive("helper"); // just the name: not addressed
    const mainRead = await tool("telegram_read").run({}, "claw");
    expect(mainRead.text).toContain("hi all");
    expect(mainRead.text).not.toContain("build the site");
    expect(mainRead.text).toContain("): helper");
    const subRead = await tool("telegram_read").run({ wait: 0 }, "helper");
    expect(subRead.text).toContain("the user, to you");
    expect(subRead.text).toContain("build the site");
    expect(subRead.text).toContain("and add tests");
  });

  it("a sub-agent never reads Telegram, and what it sends the user is signed", async () => {
    await touch("claw");
    await touch("helper");
    arrive("for the main one");
    expect((await withInbox({ text: "ok" }, "helper")).text).toBe("ok");
    expect(queue.length).toBe(1); // still waiting for the main agent
    await tool("telegram_send").run({ text: "done" }, "helper");
    await tool("telegram_send").run({ text: "great" }, "claw");
    expect(said()).toEqual(["[helper] done", "great"]);
  });

  it("shows agent-to-agent messages in Telegram unless /watch off", async () => {
    await touch("claw");
    await touch("helper");
    await tool("agent_send").run({ to: "helper", text: "make tests" }, "claw");
    expect(said().at(-1)).toBe("💬 claw → helper: make tests");
    arrive("/watch off");
    await take(0);
    const before = said().length;
    await tool("agent_send").run({ to: "main", text: "done" }, "helper");
    expect(said().length).toBe(before);
  });

  it("only the main agent talks to sub-agents; they report back; /main switches", async () => {
    await touch("claw");
    await touch("helper");
    await touch("tester");
    expect((await tool("agent_send").run({ to: "helper", text: "make tests" }, "claw")).text).toBe("Sent to helper.");
    expect((await tool("telegram_read").run({}, "helper")).text).toContain("agent claw: make tests");
    expect((await tool("agent_send").run({ to: "tester", text: "psst" }, "helper")).isError).toBe(true);
    expect((await tool("agent_send").run({ to: "main", text: "tests done" }, "helper")).text).toBe("Sent to claw.");
    expect((await withInbox({ text: "x" }, "claw")).text).toContain("agent helper: tests done");
    expect((await tool("agent_send").run({ to: "all", text: "standup" }, "claw")).text).toBe("Sent to helper, tester.");
    expect((await tool("agent_send").run({ to: "nobody", text: "?" }, "claw")).isError).toBe(true);

    arrive("/main helper");
    await take(0);
    expect((await registry()).main).toBe("helper");
    expect(said().at(-1)).toContain("main agent is now helper");
    arrive("/agents");
    await take(0);
    expect(said().at(-1)).toMatch(/⭐ helper/);
    expect((await tool("agents_list").run({}, "claw")).text).toContain("You are claw (sub-agent)");
  });

  it("shares the team through the Cloudflare hub when AGENTS_URL is set, and falls back without it", async () => {
    const team: any = { main: null, agents: {} };
    const inbox: Record<string, any[]> = {};
    let hubUp = true;
    const tgFetch = (globalThis as any).fetch;
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      if (!String(url).startsWith("https://hub.test/")) return tgFetch(url, init);
      if (!hubUp) throw new Error("down");
      expect(init.headers.authorization).toBe("Bearer hub-token");
      const b = JSON.parse(init.body);
      const json = (v: unknown) => new Response(JSON.stringify(v));
      if (b.op === "registry") return json(team);
      if (b.op === "touch") { team.agents[b.name] = { seen: new Date().toISOString() }; team.main ??= b.name; return json(team); }
      if (b.op === "deliver") { (inbox[b.to] ??= []).push(b.m); return json({ ok: true }); }
      if (b.op === "drain") { const l = inbox[b.name] ?? []; inbox[b.name] = []; return json(l); }
      if (b.op === "setMain") { team.main = b.name; return json({ found: b.name }); }
      return json({});
    });
    process.env.AGENTS_URL = "https://hub.test/agents";
    process.env.AGENTS_TOKEN = "hub-token";
    try {
      await touch("cfbot"); // an agent the Cloudflare edition registered
      await touch("claw");
      expect((await registry()).main).toBe("cfbot");
      expect((await tool("agent_send").run({ to: "claw", text: "from cloudflare" }, "cfbot")).text).toBe("Sent to claw.");
      expect(inbox.claw?.[0]?.text).toBe("from cloudflare");
      expect((await tool("telegram_read").run({}, "claw")).text).toContain("agent cfbot: from cloudflare");
      hubUp = false;
      expect((await registry()).agents).toEqual({}); // the local store, still empty
    } finally {
      delete process.env.AGENTS_URL;
      delete process.env.AGENTS_TOKEN;
    }
  });
});
