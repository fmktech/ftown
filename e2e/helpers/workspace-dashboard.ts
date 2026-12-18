import { expect } from "@playwright/test";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { CENTRIFUGO_WS_URL, E2E_DIR, UI_BASE_URL } from "./config";

const execute = promisify(execFile);
const cli = join(process.env.E2E_WORKSPACE_BRIDGE_PACKAGE ?? join(E2E_DIR, "../bridge"), "dist/ftown-cli.js");

async function ports(count: number) {
  const servers = Array.from({ length: count }, () => createServer());
  try {
    return await Promise.all(servers.map(async server => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture port");
      return address.port;
    }));
  } finally {
    await Promise.all(servers.filter(s => s.listening).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
  }
}

async function stop(proc: ChildProcess) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, "exit");
  proc.kill("SIGTERM");
  const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
  try { await exited; } finally { clearTimeout(timer); }
}

// Each owner gets a new workspace data directory, isolated tmux socket and shell cwd.
export async function withWorkspaceBridges(run: (fixture: {
  writer: string;
  member: string;
  invitation: string;
  approveBrowser(code: string): Promise<void>;
  stopMember(): Promise<void>;
  startMember(): Promise<void>;
  sessionNames(): Promise<string[][]>;
}) => Promise<void>) {
  if ([UI_BASE_URL, CENTRIFUGO_WS_URL].some(url => !["localhost", "127.0.0.1"].includes(new URL(url).hostname))) {
    throw new Error("Workspace dashboard verification requires the loopback e2e stack");
  }
  const root = await mkdtemp(join(tmpdir(), "ftwd-"));
  const processes: ChildProcess[] = [];
  const sockets: NodeJS.ProcessEnv[] = [];
  try {
    const reserved = await ports(6);
    async function owner(label: string, index: number) {
      const home = join(root, String(index));
      const tmux = join(home, "tmux");
      await mkdir(tmux, { recursive: true, mode: 0o700 });
      const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SHELL: "/bin/bash", LANG: "C.UTF-8",
        FTOWN_DATA_DIR: join(home, ".ftown/data"), TMUX_TMPDIR: tmux, FTOWN_CENTRIFUGO_URL: CENTRIFUGO_WS_URL,
        FTOWN_PEER_LAN_PORT: String(reserved[index * 3]), FTOWN_WORKSPACE_ENROLLMENT_PORT: String(reserved[index * 3 + 1]),
        FTOWN_WORKSPACE_NATIVE_PORT: String(reserved[index * 3 + 2]),
        ...(process.env.NODE_EXTRA_CA_CERTS && { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS }) };
      sockets.push(env);
      const options = { cwd: home, env, timeout: 40_000 };
      const command = async (...args: string[]) => {
        try { return (await execute(process.execPath, [cli, ...args], options)).stdout; }
        catch (error) {
          // CLI output and some arguments may contain invitations. Report the operation only.
          throw new Error(`Fixture CLI failed for ${label}: ${args[0]} (${(error as NodeJS.ErrnoException).code})`);
        }
      };
      await command("setup");
      await writeFile(join(home, "owner"), label);
      const lan = "127.0.0.1:" + env.FTOWN_PEER_LAN_PORT;
      async function start() {
        const proc = spawn(process.execPath, [cli, "start", "--foreground", "--api-url", UI_BASE_URL], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
        processes.push(proc);
        let ready = false;
        createInterface({ input: proc.stdout }).on("line", line => { if (line.includes("Ready and listening for commands")) ready = true; });
        proc.stderr.resume();
        await expect.poll(() => {
          if (proc.exitCode !== null) throw new Error(label + " exited before readiness");
          return ready;
        }, { message: label + " readiness", timeout: 35_000 }).toBe(true);
        return proc;
      }
      async function createShell() {
        await command("sessions", "create", "--name", label + " shell", "--workdir", home, "--project", "Dashboard fixture", "--new-project", "--shell", "shell", "--command", "exec env HISTFILE=/dev/null /bin/bash --norc");
      }
      return { label, home, command, start, createShell, lan };
    }
    const writer = await owner("Dashboard Writer", 0);
    const member = await owner("Dashboard Member", 1);
    const pass = join(root, "pass");
    const kit = join(root, "kit");
    await writeFile(pass, randomUUID(), { mode: 0o600 });
    const recovery = ["--passphrase-file", pass, "--recovery-kit", kit];
    await writer.command("init", "--name", writer.label, "--lan", writer.lan, ...recovery);
    await writer.command("workspace", "browser-devices", "authorize", "--origin", UI_BASE_URL, ...recovery);
    await writer.start();
    await writer.createShell();
    const invite = JSON.parse(await writer.command("invite", "--role", "bridge", "--host", "127.0.0.1"));
    const secret = join(root, "join");
    await writeFile(secret, invite.secret, { mode: 0o600 });
    const joining = member.command("join", invite.locator, "--secret-file", secret, "--name", member.label, "--lan", member.lan);
    // Handle an early rejection while we wait for the writer's pending comparison.
    void joining.catch(() => {});
    async function comparison(id: string): Promise<string | undefined> {
      const pending: { inviteId: string; comparison?: string }[] = JSON.parse(await writer.command("workspace", "pending"));
      return pending.find(row => row.inviteId === id)?.comparison;
    }
    let code: string | undefined;
    await expect.poll(async () => code = await comparison(invite.inviteId)).toMatch(/^[0-9A-F]{10}$/);
    await writer.command("approve", invite.inviteId, code!);
    await joining;
    let memberProcess = await member.start();
    await member.createShell();
    const browser = JSON.parse(await writer.command("invite", "--role", "pq-browser"));
    if (new URL(browser.url).origin !== new URL(UI_BASE_URL).origin) throw new Error("Unexpected browser invitation origin");
    await run({
      writer: writer.label,
      member: member.label,
      invitation: browser.url,
      sessionNames: () => Promise.all([writer, member].map(async owner => {
        const list: { sessions: { name: string }[] } = JSON.parse(await owner.command("sessions", "list"));
        return list.sessions.map(session => session.name);
      })),
      stopMember: async () => {
        const exited = once(memberProcess, 'exit');
        memberProcess.kill('SIGKILL');
        await exited;
      },
      startMember: async () => { memberProcess = await member.start(); },
      async approveBrowser(code) {
        await expect.poll(() => comparison(browser.inviteId)).toBe(code);
        await writer.command("approve", browser.inviteId, code);
      },
    });
  } finally {
    await Promise.all(processes.map(stop));
    await Promise.all(sockets.map(env => execute("tmux", ["-L", "ftown", "kill-server"], { env }).catch(() => {})));
    await rm(root, { force: true, recursive: true, maxRetries: 3 });
  }
}
