// A tiny key-value store: Upstash Redis over its REST API when configured
// (the Vercel Marketplace "Upstash for Redis" integration sets KV_REST_API_URL
// and KV_REST_API_TOKEN), else memory, which lasts only as long as one warm
// function instance and is meant for local runs.

type Cmd = (string | number)[];

const memory = new Map<string, { value: string; expires: number }>();

function restConfig() {
  const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL ?? "";
  const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN ?? "";
  return url && token ? { url: url.replace(/\/$/, ""), token } : null;
}

export function persistent(): boolean {
  return restConfig() !== null;
}

async function redis(cmd: Cmd): Promise<unknown> {
  const cfg = restConfig()!;
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd.map(String)),
  });
  const body = (await res.json()) as { result?: unknown; error?: string };
  if (!res.ok || body.error) throw new Error(`redis ${cmd[0]}: ${body.error ?? res.status}`);
  return body.result;
}

function live(key: string) {
  const e = memory.get(key);
  if (!e) return undefined;
  if (e.expires && e.expires < Date.now()) {
    memory.delete(key);
    return undefined;
  }
  return e;
}

export const kv = {
  async get(key: string): Promise<string | null> {
    if (restConfig()) return ((await redis(["GET", key])) as string | null) ?? null;
    return live(key)?.value ?? null;
  },
  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (restConfig()) {
      await redis(ttlSeconds ? ["SET", key, value, "EX", ttlSeconds] : ["SET", key, value]);
      return;
    }
    memory.set(key, { value, expires: ttlSeconds ? Date.now() + ttlSeconds * 1000 : 0 });
  },
  /** SET NX: true when the key was free and is now this caller's. */
  async claim(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (restConfig()) return (await redis(["SET", key, value, "NX", "EX", ttlSeconds])) === "OK";
    if (live(key)) return false;
    memory.set(key, { value, expires: Date.now() + ttlSeconds * 1000 });
    return true;
  },
  async del(key: string): Promise<void> {
    if (restConfig()) {
      await redis(["DEL", key]);
      return;
    }
    memory.delete(key);
  },
  async push(key: string, value: string): Promise<void> {
    if (restConfig()) {
      await redis(["RPUSH", key, value]);
      await redis(["EXPIRE", key, 86400]);
      return;
    }
    const list = JSON.parse(live(key)?.value ?? "[]") as string[];
    list.push(value);
    memory.set(key, { value: JSON.stringify(list), expires: Date.now() + 86400_000 });
  },
  /** Takes the whole list, leaving it empty. */
  async drain(key: string): Promise<string[]> {
    if (restConfig()) {
      const items = (await redis(["LRANGE", key, 0, -1])) as string[];
      if (items.length) await redis(["LTRIM", key, items.length, -1]);
      return items;
    }
    const list = JSON.parse(live(key)?.value ?? "[]") as string[];
    memory.delete(key);
    return list;
  },
};

/** For tests. */
export function _resetMemory() {
  memory.clear();
}
