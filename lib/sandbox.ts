// The agent's sandbox: one named, persistent Vercel Sandbox (a Firecracker
// microVM). Its filesystem is restored between sessions, so the agent's
// files, clones and installs survive the VM going to sleep; a new session
// starts on the first command after that.
import { Sandbox } from "@vercel/sandbox";
import { env } from "./env.js";

/** Ports a dev server in the sandbox can be reached on (preview_url). */
export const PORTS = [3000, 5173, 8080];

/** The sandbox's working directory. */
export const HOME = "/vercel/sandbox";

export interface Box {
  run(command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<{ exitCode: number | null; output: string; timedOut: boolean }>;
  start(command: string, opts?: { cwd?: string }): Promise<string>;
  readFile(path: string): Promise<Uint8Array | null>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  kill(id: string): Promise<void>;
  url(port: number): Promise<string>;
}

let cached: Promise<Sandbox> | null = null;

async function open(): Promise<Sandbox> {
  const params: Parameters<typeof Sandbox.getOrCreate>[0] = {
    name: env.sandboxName,
    persistent: true,
    ports: PORTS,
    timeout: env.sandboxMinutes * 60_000,
    resources: { vcpus: env.sandboxVcpus },
  };
  if (env.sandboxGitUrl) params!.source = { type: "git", url: env.sandboxGitUrl, depth: 1 };
  return Sandbox.getOrCreate(params);
}

/** The sandbox, opened (or created) once per function instance. */
export async function sandbox(): Promise<Sandbox> {
  if (!cached) cached = open().catch((e) => ((cached = null), Promise.reject(e)));
  return cached;
}

export function resolve(path: string | undefined): string {
  const p = (path ?? "").trim();
  if (!p || p === ".") return HOME;
  return p.startsWith("/") ? p : `${HOME}/${p}`;
}

function quote(s: string): string {
  return "'" + s.replaceAll("'", `'\''`) + "'";
}

/** A Box over the real Vercel Sandbox. */
export function vercelBox(): Box {
  return {
    async run(command, opts = {}) {
      const sb = await sandbox();
      const cmd = await sb.runCommand({ cmd: "bash", args: ["-lc", command], cwd: resolve(opts.cwd), detached: true });
      const timeoutMs = opts.timeoutMs ?? 120_000;
      let timedOut = false;
      const timer = new Promise<null>((r) => setTimeout(() => r(null), timeoutMs));
      const done = await Promise.race([cmd.wait(), timer]);
      if (!done) {
        timedOut = true;
        await cmd.kill().catch(() => {});
      }
      const finished = done ?? (await cmd.wait().catch(() => null));
      const output = finished ? await finished.output("both") : "";
      return { exitCode: finished?.exitCode ?? null, output, timedOut };
    },
    async start(command, opts = {}) {
      const sb = await sandbox();
      const id = "job_" + Date.now().toString(36);
      const script = `mkdir -p /tmp/jobs; (${command}) > /tmp/jobs/${id}.log 2>&1; echo $? > /tmp/jobs/${id}.exit`;
      const cmd = await sb.runCommand({ cmd: "bash", args: ["-lc", script], cwd: resolve(opts.cwd), detached: true });
      await sb.writeFiles([{ path: `/tmp/jobs/${id}.cmd`, content: cmd.cmdId }]);
      return id;
    },
    async readFile(path) {
      const sb = await sandbox();
      const buf = await sb.readFileToBuffer({ path: resolve(path) });
      return buf ? new Uint8Array(buf) : null;
    },
    async writeFile(path, content) {
      const sb = await sandbox();
      const full = resolve(path);
      const dir = full.slice(0, full.lastIndexOf("/")) || "/";
      await sb.runCommand({ cmd: "mkdir", args: ["-p", dir] });
      await sb.writeFiles([{ path: full, content }]);
    },
    async kill(id) {
      const sb = await sandbox();
      const cmdId = new TextDecoder().decode((await sb.readFileToBuffer({ path: `/tmp/jobs/${id}.cmd` })) ?? new Uint8Array()).trim();
      if (!cmdId) throw new Error(`no job ${id}`);
      const cmd = await sb.getCommand(cmdId);
      await cmd.kill();
    },
    url(port) {
      return previewUrl(port);
    },
  };
}

export async function previewUrl(port: number): Promise<string> {
  if (!PORTS.includes(port)) throw new Error(`port ${port} is not exposed; use one of ${PORTS.join(", ")}`);
  return (await sandbox()).domain(port);
}

export { quote };
