// Several agents on one bot. Each MCP client says who it is (?agent=<name> in its /api/mcp URL,
// or an X-Agent header; without one it is "claw"). One of them is the main agent: it gets the
// user's Telegram messages. The others are sub-agents: they get what is addressed to them
// ("@name ..." from the user, agent_send from another agent) and their Telegram messages are
// signed [name]. In Telegram, /agents lists them and /main <name> picks the main one.
import { kv } from "./kv.js";
import { mongoCollection } from "./memory.js";

export const DEFAULT_AGENT = "claw";
/** An agent not seen for this long is shown as offline in /agents. */
const ONLINE_MS = 10 * 60 * 1000;
const INBOX_MAX = 200;

export interface AgentMessage {
  from: string; // an agent name, or "user"
  text: string;
  at: string;
  chatId?: number;
  messageId?: number;
}

interface Registry {
  main: string | null;
  agents: Record<string, { seen: string }>;
}

/** A clean agent name from a request: letters, digits, _ and -, at most 32. */
export function agentName(req: Request | undefined): string {
  if (!req) return DEFAULT_AGENT;
  let raw = "";
  try {
    raw = new URL(req.url).searchParams.get("agent") ?? "";
  } catch {}
  raw = raw || req.headers.get("x-agent") || "";
  return cleanName(raw) || DEFAULT_AGENT;
}

export function cleanName(raw: string): string {
  return raw.trim().replace(/^@/, "").replace(/[^\p{L}\p{N}_-]+/gu, "").slice(0, 32);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Storage: MongoDB when the memory database is there (it outlives function instances), else the key-value store.
type Doc = { _id: string; v: unknown };
async function col() {
  return process.env.MONGODB_URI ? mongoCollection<Doc>("bridge").catch(() => null) : null;
}
async function load<T>(key: string, dflt: T): Promise<T> {
  const c = await col();
  if (c) return ((await c.findOne({ _id: key }))?.v as T) ?? dflt;
  const raw = await kv.get(key);
  if (!raw) return dflt;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return dflt;
  }
}
async function save(key: string, v: unknown): Promise<void> {
  const c = await col();
  if (c) {
    await c.updateOne({ _id: key }, { $set: { v } }, { upsert: true });
    return;
  }
  await kv.set(key, JSON.stringify(v));
}

const REGISTRY = "agents:registry";
const inboxKey = (name: string) => "agents:inbox:" + name.toLowerCase();

export async function registry(): Promise<Registry> {
  return load<Registry>(REGISTRY, { main: null, agents: {} });
}

/** Marks an agent as seen; the first agent ever seen becomes the main one. Returns the registry. */
export async function touch(name: string, now = new Date()): Promise<Registry> {
  const r = await registry();
  const known = Object.keys(r.agents).find((k) => same(k, name)) ?? name;
  const last = r.agents[known]?.seen;
  r.agents[known] = { seen: now.toISOString() };
  let changed = !last || now.getTime() - Date.parse(last) > 30_000;
  if (!r.main) {
    r.main = known;
    changed = true;
  }
  if (changed) await save(REGISTRY, r);
  return r;
}

export async function isMain(name: string): Promise<boolean> {
  const r = await registry();
  return !r.main || same(r.main, name);
}

/** The registered agent with this name (any case), if there is one. */
export async function findAgent(name: string): Promise<string | undefined> {
  const r = await registry();
  return Object.keys(r.agents).find((k) => same(k, cleanName(name)));
}

export async function setMain(name: string): Promise<string | undefined> {
  const r = await registry();
  const found = Object.keys(r.agents).find((k) => same(k, cleanName(name)));
  if (!found) return undefined;
  r.main = found;
  await save(REGISTRY, r);
  return found;
}

export async function forget(name: string): Promise<boolean> {
  const r = await registry();
  const found = Object.keys(r.agents).find((k) => same(k, cleanName(name)));
  if (!found) return false;
  delete r.agents[found];
  if (r.main && same(r.main, found)) r.main = Object.keys(r.agents)[0] ?? null;
  await save(REGISTRY, r);
  await save(inboxKey(found), []);
  return true;
}

export async function deliver(to: string, m: AgentMessage): Promise<void> {
  const list = await load<AgentMessage[]>(inboxKey(to), []);
  list.push(m);
  await save(inboxKey(to), list.slice(-INBOX_MAX));
}

/** Takes the agent's waiting messages, leaving its inbox empty. */
export async function drain(name: string): Promise<AgentMessage[]> {
  const list = await load<AgentMessage[]>(inboxKey(name), []);
  if (list.length) await save(inboxKey(name), []);
  return list;
}

/** "@name rest" from the user, when name is a registered agent: [agent, rest]. */
export async function addressed(text: string): Promise<[string, string] | undefined> {
  const m = /^@([\p{L}\p{N}_-]{1,32})[\s,:]+([\s\S]*)$/u.exec(text.trim());
  if (!m) return undefined;
  const found = await findAgent(m[1]);
  return found ? [found, m[2].trim()] : undefined;
}

/** The /agents answer. */
export async function describe(now = Date.now()): Promise<string> {
  const r = await registry();
  const names = Object.keys(r.agents);
  if (!names.length) return "No agents have connected yet.";
  const lines = names.map((n) => {
    const seen = Date.parse(r.agents[n].seen);
    const online = now - seen < ONLINE_MS;
    return `${r.main && same(r.main, n) ? "⭐" : "•"} ${n}: ${online ? "online" : "offline"}, last seen ${new Date(seen).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  });
  return "Agents (⭐ = main, gets your messages):\n" + lines.join("\n") + "\n\n/main <name> picks the main agent; @name <text> writes to one agent.";
}

export function formatAgentMessages(msgs: AgentMessage[]): string {
  return msgs
    .map((m) => (m.from === "user" ? `[${m.at}] the user, to you${m.messageId ? ` (chat ${m.chatId}, msg ${m.messageId})` : ""}: ${m.text}` : `[${m.at}] agent ${m.from}: ${m.text}`))
    .join("\n");
}
