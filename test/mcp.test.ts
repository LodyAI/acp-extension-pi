import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_CONFIG_ENV, registerMcpTools } from "../src/mcp.js";

const connect = vi.hoisted(() => vi.fn(async () => undefined));
const closeClient = vi.hoisted(() => vi.fn(async () => undefined));
const listTools = vi.hoisted(() =>
  vi.fn(async (_args?: { cursor?: string }) => ({
    tools: [{ name: "read", inputSchema: { type: "object" } }],
    nextCursor: undefined as string | undefined,
  })),
);
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    connect = connect;
    close = closeClient;
    listTools = listTools;
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {
    constructor(public options: unknown) {}
  },
}));
const httpTransports = vi.hoisted(
  () => [] as { url: string; headers: Record<string, string> }[],
);
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class {
    constructor(url: URL, opts?: { requestInit?: RequestInit }) {
      httpTransports.push({
        url: url.toString(),
        headers: (opts?.requestInit?.headers ?? {}) as Record<string, string>,
      });
    }
  },
}));
const originalConfig = process.env[MCP_CONFIG_ENV];
let directory: string | undefined;
afterEach(() => {
  connect.mockReset().mockResolvedValue(undefined);
  closeClient.mockReset().mockResolvedValue(undefined);
  listTools.mockReset().mockResolvedValue({
    tools: [{ name: "read", inputSchema: { type: "object" } }],
    nextCursor: undefined,
  });
  httpTransports.length = 0;
  if (originalConfig === undefined) delete process.env[MCP_CONFIG_ENV];
  else process.env[MCP_CONFIG_ENV] = originalConfig;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

async function activation(
  servers: string[],
  active: string[],
  exposure = "direct",
  http?: {
    name: string;
    url: string;
    headers: { name: string; value: string }[];
  },
) {
  directory ??= mkdtempSync(join(tmpdir(), "pi-mcp-test-"));
  const config = join(directory, "servers.json");
  writeFileSync(
    config,
    JSON.stringify([
      ...servers.map((name) => ({
        name,
        command: "synthetic",
        args: [],
        env: [],
      })),
      ...(http ? [{ ...http, type: "http" }] : []),
    ]),
  );
  process.env[MCP_CONFIG_ENV] = config;
  const tools: any[] = [];
  const handlers = new Map<string, Function>();
  const setActiveTools = vi.fn();
  const warnings = await registerMcpTools({
    on: (name: string, fn: Function) => handlers.set(name, fn),
    registerTool: (tool: any) => tools.push({ ...tool, exposure }),
    getActiveTools: () => active,
    getAllTools: () => tools,
    setActiveTools,
  } as unknown as ExtensionAPI);
  handlers.get("session_start")!();
  return { setActiveTools, warnings, tools, handlers };
}

describe("ACP MCP activation loadout", () => {
  it("skips a server that fails to connect, keeps healthy servers, and redacts SDK details", async () => {
    connect
      .mockRejectedValueOnce(new Error("spawn /secret/path ENOENT"))
      .mockResolvedValueOnce(undefined);
    const { setActiveTools, warnings } = await activation(
      ["offline", "healthy"],
      ["read"],
    );
    expect(warnings).toEqual([
      'Could not connect to MCP server "offline". Skipped for this session; check the server configuration or deselect it.',
    ]);
    expect(warnings[0]).not.toContain("/secret/path");
    expect(closeClient).toHaveBeenCalledTimes(1);
    expect(setActiveTools).toHaveBeenCalledWith(["read", "mcp_healthy_read"]);
  });

  it("reports a tools/list timeout without forwarding SDK details and keeps other servers", async () => {
    listTools
      .mockRejectedValueOnce(
        new McpError(ErrorCode.RequestTimeout, "private fixture detail"),
      )
      .mockResolvedValueOnce({
        tools: [{ name: "ping", inputSchema: { type: "object" } }],
        nextCursor: undefined,
      });
    const { setActiveTools, warnings } = await activation(
      ["catalog", "healthy"],
      [],
    );
    expect(warnings).toEqual([
      'Could not list tools from MCP server "catalog" (request timed out). Skipped for this session; check the server configuration or deselect it.',
    ]);
    expect(setActiveTools).toHaveBeenCalledWith(["mcp_healthy_ping"]);
  });

  it("leaves no partial tools or name reservations when a later tools/list page fails", async () => {
    let firstPages = 0;
    listTools.mockImplementation(async (args?: { cursor?: string }) => {
      if (args?.cursor === "page-2") throw new Error("stream broke on page 2");
      return {
        tools: [{ name: "read", inputSchema: { type: "object" } }],
        nextCursor: firstPages++ === 0 ? "page-2" : undefined,
      };
    });
    const { setActiveTools, warnings, tools } = await activation(
      ["my server", "my_server"],
      [],
    );
    expect(warnings).toEqual([
      'Could not list tools from MCP server "my server". Skipped for this session; check the server configuration or deselect it.',
    ]);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp_my_server_read"]);
    expect(setActiveTools).toHaveBeenCalledWith(["mcp_my_server_read"]);
    expect(closeClient).toHaveBeenCalledTimes(1);
  });

  it("notes skipped MCP servers in the model system prompt and omits the hook when all succeed", async () => {
    connect
      .mockRejectedValueOnce(new Error("token=secret-value"))
      .mockResolvedValueOnce(undefined);
    const failed = await activation(["offline", "healthy"], ["read"]);
    const hook = failed.handlers.get("before_agent_start");
    expect(hook).toBeTypeOf("function");
    const prompted = hook!({ systemPrompt: "Base prompt" });
    expect(prompted.systemPrompt).toContain("Base prompt");
    expect(prompted.systemPrompt).toContain(
      'Unavailable MCP servers in this session: "offline". Their tools were skipped during startup.',
    );
    expect(prompted.systemPrompt).not.toContain("secret-value");

    connect.mockReset().mockResolvedValue(undefined);
    const healthy = await activation(["healthy"], ["read"]);
    expect(healthy.handlers.has("before_agent_start")).toBe(false);
  });

  it("connects multiple MCP servers concurrently while registering tools in config order", async () => {
    const releases: Array<() => void> = [];
    connect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }),
    );
    const pending = activation(["first", "second"], []);
    while (releases.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    // Resolve the second server first to verify deterministic config-order registration.
    releases[1]!();
    releases[0]!();
    const { setActiveTools, warnings } = await pending;
    expect(warnings).toEqual([]);
    expect(setActiveTools).toHaveBeenCalledWith([
      "mcp_first_read",
      "mcp_second_read",
    ]);
  });

  it("skips a server whose normalized tool name conflicts while keeping prior and later servers", async () => {
    const { setActiveTools, warnings } = await activation(
      ["my server", "my_server", "after"],
      [],
    );
    expect(warnings).toEqual([
      'Could not register tools from MCP server "my_server": normalized tool names must be unique and at most 64 characters. Skipped for this session; check the server configuration or deselect it.',
    ]);
    expect(setActiveTools).toHaveBeenCalledWith([
      "mcp_my_server_read",
      "mcp_after_read",
    ]);
    expect(closeClient).toHaveBeenCalledTimes(1);
  });

  it("adds current MCP selection absent from restored history while preserving native user tool choices", async () => {
    const { setActiveTools, warnings } = await activation(
      ["target"],
      ["read", "user_extension_tool"],
    );
    expect(warnings).toEqual([]);
    expect(setActiveTools).toHaveBeenCalledWith([
      "read",
      "user_extension_tool",
      "mcp_target_read",
    ]);
  });

  it("keeps codemode active and delegates declaration projection to native setActiveTools", async () => {
    const { setActiveTools } = await activation(
      ["target"],
      ["codemode", "read"],
    );
    expect(setActiveTools).toHaveBeenCalledWith([
      "codemode",
      "read",
      "mcp_target_read",
    ]);
  });

  it.each(["hidden", "codemode", "deferred"])(
    "does not activate %s tools to bypass their native exposure",
    async (exposure) => {
      const { setActiveTools } = await activation(
        ["target"],
        ["codemode"],
        exposure,
      );
      expect(setActiveTools).toHaveBeenCalledWith(["codemode"]);
    },
  );

  it("does not add any tools for an empty selection", async () => {
    const { setActiveTools } = await activation([], ["bash"]);
    expect(setActiveTools).toHaveBeenCalledWith(["bash"]);
  });

  it("connects http servers through the streamable transport and forwards headers", async () => {
    const { setActiveTools, warnings } = await activation(
      [],
      ["read"],
      "direct",
      {
        name: "remote",
        url: "https://mcp.example.com/endpoint?token=redacted",
        headers: [
          { name: "Authorization", value: "Bearer secret" },
          { name: "X-Tenant", value: "acme" },
        ],
      },
    );
    expect(warnings).toEqual([]);
    expect(setActiveTools).toHaveBeenCalledWith(["read", "mcp_remote_read"]);
    expect(httpTransports).toEqual([
      {
        url: "https://mcp.example.com/endpoint?token=redacted",
        headers: { Authorization: "Bearer secret", "X-Tenant": "acme" },
      },
    ]);
  });
});
