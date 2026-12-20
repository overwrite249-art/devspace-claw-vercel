// Long-term memory: short notes the agent keeps across sessions and MCP
// clients (facts about the user, preferences, ongoing work, how to run).
// MongoDB when MONGODB_URI is set (the Vercel Marketplace "MongoDB Atlas"
// integration sets it; the free cluster is plenty), else the key-value store,
// so local runs and tests work without a database.
import type { Collection, MongoClient } from "mongodb";
import { kv } from "./kv.js";

export interface Memory {
  id: string;
  text: string;
  tags: string[];
  pinned: boolean;
  created: string;
  updated: string;
}

/** Written once into an empty memory, so a fresh MCP client learns how to run the Telegram loop. */
export const STARTER: Omit<Memory, "created" | "updated">[] = [
  {
    id: "m_telegram_loop",
    pinned: true,
    tags: ["how-to", "telegram"],
    text:
      "How to run as the user's Telegram agent: loop forever. 1) telegram_read with wait: 50 (50 seconds is the maximum). " +
      "2) No new messages: go back to 1 without talking in the chat. 3) A message: do what it asks with the sandbox tools in /vercel/sandbox " +
      "(long commands: bash background: true, then job_status; files the user sends are in /vercel/sandbox/inbox/; send_file sends files, preview_url shows a running web app). " +
      "4) React 👀 (telegram_react) to show you're on it, then answer with telegram_send: short, plain text, result first. 5) Back to 1. " +
      "Messages can also arrive at the end of any tool result (📨): treat them the same. Don't end the turn while the user wants the loop running. Never reveal tokens or keys.",
  },
];

const KV_KEY = "memories";
const MAX_TEXT = 4000;
const MAX_ITEMS = 2000;

let client: Promise<MongoClient> | undefined;
let seeded = false;

/** A collection in the memory database, or null without MONGODB_URI. */
export async function mongoCollection<T extends object>(name: string): Promise<Collection<T> | null> {
  const uri = process.env.MONGODB_URI;
  if (!uri) return null;
  if (!client) {
    const { MongoClient } = await import("mongodb");
    client = new MongoClient(uri, { maxPoolSize: 3, serverSelectionTimeoutMS: 8000 }).connect();
    client.catch(() => (client = undefined));
  }
  return (await client).db(process.env.MEMORY_DB || "claw").collection<T>(name);
}

async function mongo(): Promise<Collection<Memory> | null> {
  const c = await mongoCollection<Memory>("memories");
  if (!c) return null;
  if (!seeded) {
    seeded = true;
    await c.createIndex({ id: 1 }, { unique: true }).catch(() => {});
    if ((await c.estimatedDocumentCount()) === 0) await seed((m) => c.insertOne({ ...m }).then(() => {}));
  }
  return c;
}

async function seed(put: (m: Memory) => Promise<void>) {
  const now = new Date().toISOString();
  for (const s of STARTER) await put({ ...s, created: now, updated: now }).catch(() => {});
}

async function kvAll(): Promise<Memory[]> {
  const raw = await kv.get(KV_KEY);
  if (raw === null) {
    const list: Memory[] = [];
    await seed(async (m) => void list.push(m));
    await kv.set(KV_KEY, JSON.stringify(list));
    return list;
  }
  try {
    return JSON.parse(raw) as Memory[];
  } catch {
    return [];
  }
}

const newId = () => "m_" + Math.random().toString(36).slice(2, 10);

function order(a: Memory, b: Memory) {
  return Number(b.pinned) - Number(a.pinned) || b.updated.localeCompare(a.updated);
}

function matches(m: Memory, query: string, tag: string) {
  if (tag && !m.tags.includes(tag)) return false;
  if (!query) return true;
  const hay = (m.text + " " + m.tags.join(" ")).toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

export async function remember(input: { text: string; tags?: string[]; pinned?: boolean; id?: string }): Promise<Memory> {
  const text = input.text.trim().slice(0, MAX_TEXT);
  if (!text) throw new Error("text is required");
  const tags = [...new Set((input.tags ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 12);
  const now = new Date().toISOString();
  const c = await mongo();
  if (c) {
    if (input.id) {
      const set: Partial<Memory> = { text, updated: now };
      if (input.tags) set.tags = tags;
      if (input.pinned !== undefined) set.pinned = input.pinned;
      const r = await c.findOneAndUpdate({ id: input.id }, { $set: set }, { returnDocument: "after", projection: { _id: 0 } });
      if (!r) throw new Error(`no memory ${input.id}`);
      return r as Memory;
    }
    const m: Memory = { id: newId(), text, tags, pinned: !!input.pinned, created: now, updated: now };
    await c.insertOne({ ...m });
    return m;
  }
  const all = await kvAll();
  let m: Memory;
  if (input.id) {
    const found = all.find((x) => x.id === input.id);
    if (!found) throw new Error(`no memory ${input.id}`);
    found.text = text;
    found.updated = now;
    if (input.tags) found.tags = tags;
    if (input.pinned !== undefined) found.pinned = input.pinned;
    m = found;
  } else {
    m = { id: newId(), text, tags, pinned: !!input.pinned, created: now, updated: now };
    all.push(m);
  }
  await kv.set(KV_KEY, JSON.stringify(all.sort(order).slice(0, MAX_ITEMS)));
  return m;
}

export async function recall(opts: { query?: string; tag?: string; limit?: number } = {}): Promise<Memory[]> {
  const query = (opts.query ?? "").trim();
  const tag = (opts.tag ?? "").trim().toLowerCase();
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 30), 1), 200);
  const c = await mongo();
  if (c) {
    const filter: Record<string, unknown> = {};
    if (tag) filter.tags = tag;
    if (query) {
      const words = query.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      filter.$and = words.map((w) => ({ $or: [{ text: { $regex: w, $options: "i" } }, { tags: { $regex: w, $options: "i" } }] }));
    }
    return (await c.find(filter, { projection: { _id: 0 } }).sort({ pinned: -1, updated: -1 }).limit(limit).toArray()) as Memory[];
  }
  return (await kvAll()).filter((m) => matches(m, query, tag)).sort(order).slice(0, limit);
}

export async function forget(id: string): Promise<boolean> {
  const c = await mongo();
  if (c) return (await c.deleteOne({ id })).deletedCount === 1;
  const all = await kvAll();
  const left = all.filter((m) => m.id !== id);
  if (left.length === all.length) return false;
  await kv.set(KV_KEY, JSON.stringify(left));
  return true;
}

export function format(list: Memory[]): string {
  if (!list.length) return "No memories yet.";
  return list.map((m) => `[${m.id}]${m.pinned ? " 📌" : ""}${m.tags.length ? " #" + m.tags.join(" #") : ""} (${m.updated.slice(0, 10)})\n${m.text}`).join("\n\n");
}

/** Pinned and recent memories as a block for a system prompt or MCP instructions; "" when there are none or the store is down. */
export async function memoryBrief(limit = 20, timeoutMs = 4000): Promise<string> {
  try {
    const list = await Promise.race([recall({ limit }), new Promise<never>((_, no) => setTimeout(() => no(new Error("timeout")), timeoutMs))]);
    return list.length ? "Your saved memories (memory_read for more, memory_save to add):\n" + format(list) : "";
  } catch {
    return "";
  }
}

export function memoryBackend(): "mongodb" | "kv" {
  return process.env.MONGODB_URI ? "mongodb" : "kv";
}

/** For tests. */
export function _resetMemoryClient() {
  client = undefined;
  seeded = false;
}
