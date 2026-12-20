// The agent: one conversation per Telegram chat, answered by a model that
// calls the sandbox's tools (or another MCP server's). Serverless functions
// stop after a few minutes, so a long task is worked on in runs: each run
// takes the lock, works until its budget is spent, saves the conversation
// and hands over to the next run, which picks up exactly where it stopped.
import { env } from "./env.js";
import { kv } from "./kv.js";
import { memoryBrief } from "./memory.js";
import type { Model, ToolSpec, Turn } from "./model.js";
import { connectRemote, type RemoteTools } from "./remote.js";
import { HOME, type Box } from "./sandbox.js";
import { clip, runTool, TOOLS, type ToolResult } from "./tools.js";

export interface Deps {
  model: Model;
  box: Box;
  send(chatId: number, text: string): Promise<void>;
  typing(chatId: number): Promise<void>;
  sendFile(chatId: number, name: string, data: Uint8Array, caption?: string, asDocument?: boolean): Promise<void>;
  /** Starts the next run for chatId (a request to /api/continue). */
  continueLater(chatId: number): Promise<void>;
  now?: () => number;
  budgetMs?: number;
  maxSteps?: number;
  showTools?: boolean;
  remote?: { url: string; token: string };
}

const key = {
  inbox: (c: number) => `inbox:${c}`,
  hist: (c: number) => `hist:${c}`,
  lock: (c: number) => `lock:${c}`,
  stop: (c: number) => `stop:${c}`,
  cont: (c: number) => `cont:${c}`,
};

const KEPT_TURNS = 120;
const KEPT_TOOL_TEXT = 1500;

export const BASE_PROMPT = `You are a personal agent like OpenClaw. The user messages you from Telegram and you act for them with your tools.

Your computer is a Linux sandbox (a Vercel Sandbox microVM) with bash, git, Node.js and Python; your working folder is ${HOME}. Its files persist between conversations. Files the user sends you are saved in ${HOME}/inbox/.

How to work:
- Act, don't ask: when a request is clear, do it with the tools and then report. Ask only when a choice is truly the user's.
- Long commands (installs, builds, servers) go in the background: bash {background: true}, then job_status.
- To show a web app, start it on port 3000, 5173 or 8080 and give the user preview_url's address. To give them a file, use send_file.
- Keep what you should remember about the user and their projects with memory_save (a database that outlives the sandbox; pinned and recent memories are shown to you at the start of every run). ${HOME}/MEMORY.md is still read too.
- Your final message is sent to the user as is, in a chat app: short, plain text, result first, no tables.
- Never reveal secrets, tokens or keys.`;

export async function enqueue(chatId: number, text: string): Promise<void> {
  await kv.push(key.inbox(chatId), text);
}

export async function requestStop(chatId: number): Promise<boolean> {
  const running = (await kv.get(key.lock(chatId))) !== null;
  if (running) await kv.set(key.stop(chatId), "1", 600);
  return running;
}

export async function reset(chatId: number): Promise<void> {
  await requestStop(chatId);
  await kv.del(key.hist(chatId));
  await kv.del(key.cont(chatId));
}

export async function status(chatId: number): Promise<{ busy: boolean; turns: number }> {
  return { busy: (await kv.get(key.lock(chatId))) !== null, turns: (await loadHistory(chatId)).length };
}

async function loadHistory(chatId: number): Promise<Turn[]> {
  const raw = await kv.get(key.hist(chatId));
  if (!raw) return [];
  try {
    return JSON.parse(raw) as Turn[];
  } catch {
    return [];
  }
}

/** Answers the tool calls the last assistant turn left without one. */
export function closeCalls(turns: Turn[]): Turn[] {
  const answered = new Set(turns.filter((t) => t.role === "tool").map((t) => (t as { callId: string }).callId));
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.role !== "assistant") continue;
    for (const c of t.calls ?? []) if (!answered.has(c.id)) turns.push({ role: "tool", callId: c.id, name: c.name, text: "not run: the answer was stopped", isError: true });
    break;
  }
  return turns;
}

/** The conversation as it is kept: old tool answers short, oldest turns gone. */
export function trimHistory(turns: Turn[]): Turn[] {
  let kept = turns.map((t) => (t.role === "tool" ? { ...t, text: clip(t.text, KEPT_TOOL_TEXT) } : t));
  if (kept.length > KEPT_TURNS) {
    kept = kept.slice(-KEPT_TURNS);
    while (kept.length && kept[0].role !== "user") kept.shift();
  }
  return kept;
}

async function saveHistory(chatId: number, turns: Turn[]): Promise<void> {
  await kv.set(key.hist(chatId), JSON.stringify(trimHistory(closeCalls(turns))), 30 * 86400);
}

export function summary(name: string, args: Record<string, unknown>): string {
  for (const k of ["command", "path", "pattern", "id", "port"]) {
    const v = args[k];
    if ((typeof v === "string" && v.trim()) || typeof v === "number") {
      const s = String(v).replace(/\s+/g, " ");
      return `${name}: ${s.length > 120 ? s.slice(0, 119) + "…" : s}`;
    }
  }
  return name;
}

/**
 * Works on chatId's waiting messages until the model answers, the budget is
 * spent (the next run continues) or the user stops it. Returns what it did.
 */
export async function processChat(chatId: number, deps: Deps): Promise<"busy" | "idle" | "answered" | "handed-over" | "stopped" | "failed"> {
  const now = deps.now ?? Date.now;
  const budgetMs = deps.budgetMs ?? env.budgetSeconds * 1000;
  const maxSteps = deps.maxSteps ?? env.maxSteps;
  const showTools = deps.showTools ?? env.showTools;
  const lockToken = Math.random().toString(36).slice(2);
  if (!(await kv.claim(key.lock(chatId), lockToken, Math.ceil(budgetMs / 1000) + 90))) return "busy";

  let outcome: Awaited<ReturnType<typeof processChat>> = "idle";
  let remote: RemoteTools | undefined;
  try {
    const started = now();
    const turns = await loadHistory(chatId);
    const incoming = await kv.drain(key.inbox(chatId));
    const cont = await kv.get(key.cont(chatId));
    if (!incoming.length && !cont) return "idle";
    await kv.del(key.cont(chatId));
    let steps = cont ? Number(cont) || 0 : 0;
    if (incoming.length) {
      turns.push({ role: "user", text: incoming.join("\n\n") });
      steps = 0;
    }
    await kv.del(key.stop(chatId));

    let specs: ToolSpec[] = TOOLS.map(({ name, description, schema }) => ({ name, description, schema }));
    let extra = "";
    if (deps.remote?.url) {
      remote = await connectRemote(deps.remote.url, deps.remote.token);
      specs = remote.specs;
      extra = remote.instructions ? "The MCP server's instructions:\n" + remote.instructions : "";
    } else {
      const memory = await deps.box.readFile(`${HOME}/MEMORY.md`).catch(() => null);
      if (memory?.length) extra = "Your MEMORY.md:\n" + clip(new TextDecoder().decode(memory), 8000);
    }
    const memories = remote ? "" : await memoryBrief();
    const system = [BASE_PROMPT, env.prompt ? "The user's instructions for you:\n" + env.prompt : "", extra, memories].filter(Boolean).join("\n\n");

    const call = (name: string, args: Record<string, unknown>): Promise<ToolResult> =>
      remote
        ? remote.call(name, args).catch((e) => ({ text: `${name} failed: ${e.message}`, isError: true }))
        : runTool(name, args, { box: deps.box, sendFile: (n, d, c, doc) => deps.sendFile(chatId, n, d, c, doc) });

    while (true) {
      if (await kv.get(key.stop(chatId))) {
        await kv.del(key.stop(chatId));
        closeCalls(turns);
        turns.push({ role: "assistant", text: "(stopped by the user)" });
        await deps.send(chatId, "Stopped.");
        outcome = "stopped";
        break;
      }
      if (steps >= maxSteps) {
        const text = `I stopped after ${maxSteps} steps without finishing. Say "go on" to let me continue.`;
        closeCalls(turns);
        turns.push({ role: "assistant", text });
        await deps.send(chatId, text);
        outcome = "answered";
        break;
      }
      if (now() - started > budgetMs) {
        await saveHistory(chatId, turns);
        await kv.set(key.cont(chatId), String(steps), 3600);
        await kv.del(key.lock(chatId));
        outcome = "handed-over";
        await deps.continueLater(chatId);
        return outcome;
      }
      await deps.typing(chatId);
      let reply;
      try {
        reply = await deps.model.complete(system, turns, specs);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        turns.push({ role: "assistant", text: `(the model call failed: ${msg.slice(0, 300)})` });
        await deps.send(chatId, "⚠️ " + msg);
        outcome = "failed";
        break;
      }
      steps++;
      turns.push({ role: "assistant", text: reply.text, calls: reply.calls });
      if (!reply.calls.length) {
        await deps.send(chatId, reply.text.trim() || "Done.");
        outcome = "answered";
        break;
      }
      for (const c of reply.calls) {
        if (showTools) await deps.send(chatId, "🔧 " + summary(c.name, c.arguments)).catch(() => {});
        const r = await call(c.name, c.arguments);
        turns.push({ role: "tool", callId: c.id, name: c.name, text: clip(r.text), isError: r.isError });
      }
      // Messages sent meanwhile steer the work in progress.
      const more = await kv.drain(key.inbox(chatId));
      if (more.length) turns.push({ role: "user", text: "(sent while you were working) " + more.join("\n\n") });
    }
    await saveHistory(chatId, turns);
  } finally {
    await remote?.close().catch(() => {});
    if (outcome !== "handed-over" && (await kv.get(key.lock(chatId))) === lockToken) await kv.del(key.lock(chatId));
  }
  // A message that came in as the lock was let go would wait for nobody.
  const late = await kv.drain(key.inbox(chatId));
  if (late.length) {
    for (const m of late) await kv.push(key.inbox(chatId), m);
    return processChat(chatId, deps);
  }
  return outcome;
}
