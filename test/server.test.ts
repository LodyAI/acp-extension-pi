import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { Agent, Stream } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  agent: undefined as Agent | undefined,
  realProtocol: false,
  runtimes: [] as any[],
  launches: [] as any[],
  launchArgs: [] as string[][],
  killerCalls: [] as Array<{
    command: string;
    args: string[];
    options: any;
    proc: EventEmitter;
  }>,
  nextChildPid: undefined as number | undefined,
  validateCwd: vi.fn(),
  fork: vi.fn(),
  initialize: vi.fn(),
  PiMcpStartupError: class PiMcpStartupError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "PiMcpStartupError";
    }
  },
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: any) => {
      const proc = new EventEmitter();
      mocks.killerCalls.push({ command, args, options, proc });
      return proc as any;
    },
  };
});
vi.mock("@agentclientprotocol/sdk", async (original) => {
  const actual = await original<typeof import("@agentclientprotocol/sdk")>();
  return {
    ...actual,
    AgentSideConnection: class {
      signal = new AbortController().signal;
      constructor(factory: any, stream: Stream) {
        if (mocks.realProtocol)
          return new actual.AgentSideConnection(factory, stream);
        mocks.agent = factory({
          sessionUpdate: vi.fn(),
          extNotification: vi.fn(),
          requestPermission: vi.fn(async () => ({
            outcome: { outcome: "cancelled" },
          })),
        });
      }
    },
  };
});
vi.mock("cross-spawn", () => ({
  default: (_command: string, _args: string[], options: any) => {
    const pid = mocks.nextChildPid;
    mocks.nextChildPid = undefined;
    const child = Object.assign(new EventEmitter(), {
      pid,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(),
    });
    mocks.launches.push({ options, child });
    return child;
  },
}));
vi.mock("../src/launch.js", () => ({
  resolvePiLaunch: (args: string[]) => {
    mocks.launchArgs.push(args);
    return { command: "pi", args };
  },
}));
vi.mock("../src/sessions.js", () => ({
  listPiSessions: vi.fn(),
  validateSessionCwd: mocks.validateCwd,
  forkPiSession: mocks.fork,
}));
vi.mock("../src/connection.js", () => ({
  initializeResponse: () => ({}),
  PiMcpStartupError: mocks.PiMcpStartupError,
  PiRpcConnection: class {
    id = `/session-${mocks.runtimes.length}.jsonl`;
    busy = false;
    constructor(
      _stream: any,
      public host: any,
      _decorate?: any,
      public initialSession?: any,
    ) {
      mocks.runtimes.push(this);
    }
    initialize = mocks.initialize;
    close = vi.fn();
    newSession = vi.fn(async (request) => {
      await this.host.configureWorkspace({
        cwd: request.cwd,
        additionalDirectories: request.additionalDirectories ?? [],
      });
      return { sessionId: this.id };
    });
    resumeSession = vi.fn(async (request) => {
      await this.host.configureWorkspace({
        cwd: request.cwd,
        additionalDirectories: request.additionalDirectories ?? [],
      });
      this.id = request.sessionId;
      return {};
    });
    loadSession = vi.fn(async (request) => this.resumeSession(request));
    prompt = vi.fn(async () => ({ stopReason: "end_turn" }));
    cancel = vi.fn();
    setSessionConfigOption = vi.fn();
    request = vi.fn();
    withIdle = vi.fn(async (action) => {
      if (this.busy) throw new Error("active prompt");
      return action();
    });
  },
}));
import { serve } from "../src/server.js";

const running: ReturnType<typeof serve>[] = [];
const start = () => {
  const server = serve({
    readable: new ReadableStream(),
    writable: new WritableStream(),
  });
  running.push(server);
  return mocks.agent!;
};
const workspace = (index: number) =>
  JSON.parse(
    readFileSync(
      mocks.launches[index].options.env.LODY_PI_WORKSPACE_CONFIG,
      "utf8",
    ),
  );
beforeEach(() => {
  mocks.realProtocol = false;
  mocks.runtimes.length = 0;
  mocks.launches.length = 0;
  mocks.launchArgs.length = 0;
  mocks.killerCalls.length = 0;
  mocks.nextChildPid = undefined;
  mocks.validateCwd.mockReset().mockResolvedValue(undefined);
  mocks.fork.mockReset().mockResolvedValue("/fork.jsonl");
  mocks.initialize.mockReset().mockResolvedValue({});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(running.splice(0).map((server) => server.close()));
  for (const { child } of mocks.launches) {
    child.stderr.unpipe(process.stderr);
    child.stderr.destroy();
    child.stdout.destroy();
    child.stdin.destroy();
  }
});

describe("native session runtime ownership", () => {
  it.each([
    "newSession",
    "resumeSession",
    "loadSession",
    "unstable_forkSession",
  ] as const)("accepts streamable HTTP MCP servers on %s", async (method) => {
    const agent = start();
    const http = {
      name: "remote",
      type: "http",
      url: "https://mcp.example.com/mcp",
      headers: [{ name: "Authorization", value: "Bearer token" }],
    };
    const sessionId = "/session-0.jsonl";
    if (method === "newSession") {
      await expect(
        agent[method]({ cwd: "/main", mcpServers: [http] }),
      ).resolves.toMatchObject({ sessionId });
    } else if (method === "unstable_forkSession") {
      await agent.newSession({ cwd: "/main", mcpServers: [] });
      await expect(
        agent[method]!({ sessionId, cwd: "/main", mcpServers: [http] }),
      ).resolves.toBeTruthy();
    } else {
      await agent.newSession({ cwd: "/main", mcpServers: [] });
      await expect(
        agent[method]!({ sessionId, cwd: "/main", mcpServers: [http] }),
      ).resolves.toBeTruthy();
    }
  });

  it.each(["sse", "acp"] as const)(
    "still rejects %s MCP transports with a specific message",
    async (type) => {
      const agent = start();
      const server =
        type === "sse"
          ? {
              name: "legacy",
              type,
              url: "https://mcp.example.com/sse",
              headers: [],
            }
          : { name: "nested", type, serverId: "srv-1" };
      await expect(
        agent.newSession({ cwd: "/main", mcpServers: [server as never] }),
      ).rejects.toThrow(
        "Pi supports stdio and streamable HTTP MCP servers only",
      );
      expect(mocks.launches).toHaveLength(0);
    },
  );

  it("routes independent new sessions and keeps activation directory replacement private", async () => {
    const agent = start();
    const first = await agent.newSession({
      cwd: "/main",
      mcpServers: [],
      additionalDirectories: ["/a"],
    });
    const second = await agent.newSession({
      cwd: "/other",
      mcpServers: [],
      additionalDirectories: ["/sibling"],
    });
    for (const roots of [["/b"], [], undefined]) {
      await agent.resumeSession!({
        sessionId: first.sessionId,
        cwd: "/main",
        mcpServers: [],
        additionalDirectories: roots,
      });
      expect(workspace(0).additionalDirectories).toEqual(roots ?? []);
      expect(workspace(1).additionalDirectories).toEqual(["/sibling"]);
    }
    await agent.prompt({ sessionId: first.sessionId, prompt: [] });
    await agent.prompt({ sessionId: second.sessionId, prompt: [] });
    expect(mocks.runtimes).toHaveLength(2);
    expect(mocks.runtimes[0].prompt).toHaveBeenCalledWith({
      sessionId: first.sessionId,
      prompt: [],
    });
    expect(mocks.runtimes[1].prompt).toHaveBeenCalledWith({
      sessionId: second.sessionId,
      prompt: [],
    });
  });

  it("validates workspace and persisted cwd before spawning or reconfiguring load/resume", async () => {
    const agent = start();
    await expect(
      agent.newSession({ cwd: "relative", mcpServers: [] }),
    ).rejects.toThrow();
    expect(mocks.launches).toHaveLength(0);
    await agent.newSession({
      cwd: "/main",
      mcpServers: [],
      additionalDirectories: ["/a"],
    });
    mocks.validateCwd.mockRejectedValue(new Error("cwd mismatch"));
    for (const method of [agent.loadSession!, agent.resumeSession!]) {
      await expect(
        method({
          sessionId: "/session-0.jsonl",
          cwd: "/wrong",
          mcpServers: [],
        }),
      ).rejects.toThrow("cwd mismatch");
      await expect(
        method({ sessionId: "/cold.jsonl", cwd: "/wrong", mcpServers: [] }),
      ).rejects.toThrow("cwd mismatch");
    }
    expect(mocks.launches).toHaveLength(1);
    expect(mocks.runtimes[0].resumeSession).not.toHaveBeenCalled();
    expect(workspace(0).additionalDirectories).toEqual(["/a"]);
  });

  it.each([undefined, "completed-leaf"])(
    "forks independently at %s, admitting an exact boundary while the source runs",
    async (turnId) => {
      const agent = start();
      const source = await agent.newSession({
        cwd: "/main",
        mcpServers: [],
        additionalDirectories: ["/a"],
      });
      mocks.runtimes[0].busy = true;
      const targetCwd = resolve("fork-target");
      const request = {
        sessionId: source.sessionId,
        cwd: targetCwd,
        mcpServers: [],
        additionalDirectories: ["/b"],
        ...(turnId
          ? { _meta: { lody: { forkAtTurn: { version: 1, turnId } } } }
          : {}),
      };
      if (!turnId) {
        await expect(agent.unstable_forkSession!(request)).rejects.toThrow(
          "active prompt",
        );
        expect(mocks.launches).toHaveLength(1);
        mocks.runtimes[0].busy = false;
      }
      const fork = await agent.unstable_forkSession!(request);
      expect(fork.sessionId).toBe("/fork.jsonl");
      expect(mocks.fork).toHaveBeenCalledWith(
        source.sessionId,
        targetCwd,
        turnId,
      );
      expect(mocks.runtimes[0].resumeSession).not.toHaveBeenCalled();
      expect(workspace(0)).toEqual({
        cwd: "/main",
        additionalDirectories: ["/a"],
      });
      expect(workspace(1)).toEqual({
        cwd: targetCwd,
        additionalDirectories: ["/b"],
      });
      expect(
        await agent.prompt({ sessionId: source.sessionId, prompt: [] }),
      ).toEqual({ stopReason: "end_turn" });
      expect(
        await agent.prompt({ sessionId: fork.sessionId, prompt: [] }),
      ).toEqual({ stopReason: "end_turn" });
    },
  );

  it("cold-loads once, rejects competing lifecycle requests, and closes every private runtime", async () => {
    const agent = start();
    let ready!: () => void;
    mocks.initialize.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
    );
    const loading = agent.loadSession!({
      sessionId: "/cold.jsonl",
      cwd: "/main",
      mcpServers: [],
      additionalDirectories: ["/cold-root"],
    });
    await expect(
      agent.newSession({ cwd: "/main", mcpServers: [] }),
    ).rejects.toThrow("lifecycle");
    ready();
    await loading;
    await agent.loadSession!({
      sessionId: "/cold.jsonl",
      cwd: "/main",
      mcpServers: [],
    });
    expect(mocks.launches).toHaveLength(1);
    expect(workspace(0).additionalDirectories).toEqual([]);
    await agent.newSession({ cwd: "/main", mcpServers: [] });
    const files = mocks.launches.map(
      (launch) => launch.options.env.LODY_PI_WORKSPACE_CONFIG,
    );
    await running[0].close();
    expect(files.every((file) => !existsSync(file))).toBe(true);
    expect(mocks.runtimes.every((pi) => pi.close.mock.calls.length === 1)).toBe(
      true,
    );
  });
  it("fails the whole ACP connection on unexpected Pi exit and cleans sibling runtimes", async () => {
    const previousExitCode = process.exitCode;
    try {
      const agent = start();
      const first = await agent.newSession({ cwd: "/main", mcpServers: [] });
      await agent.newSession({ cwd: "/other", mcpServers: [] });
      mocks.launches[0].child.emit("exit", 1, null);
      await running[0].closed;
      expect(process.exitCode).toBe(1);
      expect(
        mocks.runtimes.every((pi) => pi.close.mock.calls.length === 1),
      ).toBe(true);
      await expect(
        agent.prompt({ sessionId: first.sessionId, prompt: [] }),
      ).rejects.toThrow("closed");
    } finally {
      process.exitCode = previousExitCode;
    }
  });
  it("fails the connection when native startup initialization fails before Pi exits", async () => {
    const previousExitCode = process.exitCode;
    try {
      const agent = start();
      const source = await agent.newSession({ cwd: "/main", mcpServers: [] });
      mocks.initialize.mockRejectedValueOnce(
        new Error("Required extension failed"),
      );
      await expect(
        agent.newSession({ cwd: "/other", mcpServers: [] }),
      ).rejects.toThrow("Required extension failed");
      await running[0].closed;
      expect(process.exitCode).toBe(1);
      expect(mocks.runtimes).toHaveLength(2);
      expect(
        mocks.runtimes.every((pi) => pi.close.mock.calls.length === 1),
      ).toBe(true);
      await expect(
        agent.prompt({ sessionId: source.sessionId, prompt: [] }),
      ).rejects.toThrow("closed");
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("keeps sibling sessions alive when configuration fails after successful native startup", async () => {
    const previousExitCode = process.exitCode;
    const agent = start();
    const source = await agent.newSession({ cwd: "/main", mcpServers: [] });
    mocks.initialize.mockImplementationOnce(async () => {
      mocks.runtimes
        .at(-1)
        .newSession.mockRejectedValueOnce(new Error("Invalid configuration"));
      return {};
    });
    await expect(
      agent.newSession({ cwd: "/other", mcpServers: [] }),
    ).rejects.toThrow("Invalid configuration");
    expect(process.exitCode).toBe(previousExitCode);
    expect(mocks.runtimes[0].close).not.toHaveBeenCalled();
    expect(mocks.runtimes[1].close).toHaveBeenCalledOnce();
    await expect(
      agent.prompt({ sessionId: source.sessionId, prompt: [] }),
    ).resolves.toEqual({ stopReason: "end_turn" });
  });
  it("rejects startup with extension diagnostics before shutdown completes", async () => {
    const previousExitCode = process.exitCode;
    try {
      const agent = start();
      const events: string[] = [];
      void running[0].closed.then(() => events.push("closed"));
      mocks.initialize.mockImplementationOnce(async () => {
        const stderr = mocks.launches.at(-1).child.stderr;
        stderr.unpipe(process.stderr);
        stderr.emit(
          "data",
          "Failed to load extension synthetic-failure.ts: fixture error\n",
        );
        throw new Error("Required extension did not initialize");
      });
      await expect(
        agent.newSession({ cwd: "/main", mcpServers: [] }).catch((error) => {
          events.push("rejected");
          throw error;
        }),
      ).rejects.toThrow(
        "Failed to load extension synthetic-failure.ts: fixture error",
      );
      await running[0].closed;
      expect(events).toEqual(["rejected", "closed"]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
  it("waits for the real SDK startup error response write before resolving closed", async () => {
    const previousExitCode = process.exitCode;
    mocks.realProtocol = true;
    let releaseWrite!: () => void;
    let responseStarted!: (message: any) => void;
    const response = new Promise<any>((resolve) => {
      responseStarted = resolve;
    });
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const inbound = new TransformStream();
    const server = serve({
      readable: inbound.readable,
      writable: new WritableStream({
        async write(message) {
          responseStarted(message);
          await writeGate;
        },
      }),
    });
    running.push(server);
    let closed = false;
    void server.closed.then(() => {
      closed = true;
    });
    mocks.initialize.mockImplementationOnce(async () => {
      const stderr = mocks.launches.at(-1).child.stderr;
      stderr.unpipe(process.stderr);
      stderr.emit(
        "data",
        "Failed to load extension conflict.ts: Tool todo conflicts with packaged extension\n",
      );
      throw new Error("Required extension did not initialize");
    });
    const writer = inbound.writable.getWriter();
    try {
      await writer.write({
        jsonrpc: "2.0",
        id: 7,
        method: "session/new",
        params: { cwd: "/main", mcpServers: [] },
      });
      const message = await response;
      expect(message.id).toBe(7);
      expect(message.error.data.details).toContain("Tool todo conflicts with");
      expect(closed).toBe(false);
      releaseWrite();
      await server.closed;
      expect(closed).toBe(true);
      expect(process.exitCode).toBe(1);
    } finally {
      releaseWrite();
      await writer.close();
      writer.releaseLock();
      process.exitCode = previousExitCode;
    }
  });

  it("initializes and updates the per-runtime permission config file and removes it on close", async () => {
    const agent = start();
    await agent.newSession({ cwd: "/main", mcpServers: [] });
    const permissionPath =
      mocks.launches[0].options.env.LODY_PI_PERMISSION_CONFIG;
    expect(JSON.parse(readFileSync(permissionPath, "utf8"))).toEqual({
      mode: "ask",
    });
    await mocks.runtimes[0].host.configurePermission("full-access");
    expect(JSON.parse(readFileSync(permissionPath, "utf8"))).toEqual({
      mode: "full-access",
    });
    await running.pop()!.close();
    expect(existsSync(permissionPath)).toBe(false);
  });

  it("writes requested MCP servers before spawn and passes --session only for cold opens", async () => {
    const agent = start();
    const http = {
      name: "remote",
      type: "http" as const,
      url: "https://mcp.example.com/mcp",
      headers: [],
    };
    await agent.newSession({ cwd: "/main", mcpServers: [http] });
    expect(
      JSON.parse(
        readFileSync(mocks.launches[0].options.env.LODY_PI_MCP_CONFIG, "utf8"),
      ),
    ).toEqual([http]);
    expect(mocks.launchArgs[0]).not.toContain("--session");
    expect(mocks.runtimes[0].initialSession).toEqual({ kind: "new" });

    await agent.resumeSession!({
      sessionId: "/cold-resume.jsonl",
      cwd: "/main",
      mcpServers: [http],
    });
    expect(mocks.launchArgs[1]).toContain("--session");
    expect(
      mocks.launchArgs[1][mocks.launchArgs[1].indexOf("--session") + 1],
    ).toBe("/cold-resume.jsonl");
    expect(mocks.runtimes[1].initialSession).toEqual({
      kind: "open",
      sessionId: "/cold-resume.jsonl",
    });
  });

  it("keeps sibling sessions alive when MCP initialization fails during startup", async () => {
    const previousExitCode = process.exitCode;
    const agent = start();
    const source = await agent.newSession({ cwd: "/main", mcpServers: [] });
    mocks.initialize.mockRejectedValueOnce(
      new mocks.PiMcpStartupError('Could not connect to MCP server "offline".'),
    );
    await expect(
      agent.newSession({ cwd: "/other", mcpServers: [] }),
    ).rejects.toThrow('Could not connect to MCP server "offline".');
    expect(process.exitCode).toBe(previousExitCode);
    expect(mocks.runtimes[0].close).not.toHaveBeenCalled();
    expect(mocks.runtimes[1].close).toHaveBeenCalledOnce();
    await expect(
      agent.prompt({ sessionId: source.sessionId, prompt: [] }),
    ).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("force-kills a hung Windows Pi runtime via system taskkill after the stdin EOF grace expires", async () => {
    vi.useFakeTimers();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const agent = start();
    mocks.nextChildPid = 4242;
    await agent.newSession({ cwd: "/main", mcpServers: [] });
    const { child } = mocks.launches[0];
    let stdinEnded = false;
    child.stdin.once("finish", () => {
      stdinEnded = true;
    });
    const closing = running.pop()!.close();
    await vi.advanceTimersByTimeAsync(999);
    expect(stdinEnded).toBe(true);
    expect(mocks.killerCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.killerCalls).toHaveLength(1);
    expect(mocks.killerCalls[0].command).toMatch(
      /[\\/]System32[\\/]taskkill\.exe$/i,
    );
    expect(mocks.killerCalls[0].args).toEqual(["/pid", "4242", "/T", "/F"]);
    // Non-zero taskkill exit while child is still alive triggers child.kill fallback.
    mocks.killerCalls[0].proc.emit("exit", 1, null);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.exitCode = 1;
    child.emit("exit", 1, null);
    await closing;
  });

  it("skips Windows taskkill when the Pi runtime exits within the stdin EOF grace", async () => {
    vi.useFakeTimers();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const agent = start();
    mocks.nextChildPid = 5151;
    await agent.newSession({ cwd: "/main", mcpServers: [] });
    const { child } = mocks.launches[0];
    const closing = running.pop()!.close();
    await vi.advanceTimersByTimeAsync(200);
    child.exitCode = 0;
    child.emit("exit", 0, null);
    await closing;
    expect(mocks.killerCalls).toHaveLength(0);
    expect(child.kill).not.toHaveBeenCalled();
  });
});
