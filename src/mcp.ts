import { readFile } from "node:fs/promises";
import type { McpServer } from "@agentclientprotocol/sdk";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  McpError,
  ErrorCode,
  TextContentSchema,
  ImageContentSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const outputSchema = z.toJSONSchema(
  CallToolResultSchema.extend({
    content: z.array(z.union([TextContentSchema, ImageContentSchema])),
  }).pick({ content: true, structuredContent: true, isError: true }),
) as ToolDefinition["outputSchema"];

export const MCP_CONFIG_ENV = "LODY_PI_MCP_CONFIG";
type StdioServer = Extract<McpServer, { command: string }>;
type HttpServer = Extract<McpServer, { url: string }>;
type SelectedServer = StdioServer | HttpServer;

function createTransport(server: SelectedServer) {
  if ("url" in server)
    return new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: Object.fromEntries(
          server.headers.map(({ name, value }) => [name, value]),
        ),
      },
    });
  return new StdioClientTransport({
    command: server.command,
    args: server.args,
    env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
    cwd: process.cwd(),
    stderr: "ignore",
  });
}

/** Loaded in Pi: native tools own calls and cancellation; the SDK owns transport. */
export async function registerMcpTools(pi: ExtensionAPI): Promise<string[]> {
  const configPath = process.env[MCP_CONFIG_ENV];
  if (!configPath) throw new Error("Missing Lody Pi runtime configuration");
  const servers = JSON.parse(
    await readFile(configPath, "utf8"),
  ) as SelectedServer[];
  const clients: Client[] = [];
  const tools = new Set<string>();
  const warnings: string[] = [];
  const close = async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
  };
  pi.on("session_shutdown", close);
  pi.on("session_start", () => {
    // Native resume restores the transcript's declared loadout after registering
    // extensions. This activation's selected MCP tools may not exist in that
    // transcript. Add their direct declarations through the native API, keeping
    // every non-MCP selection and native filtering/codemode projection intact.
    // Old request tools are absent from the newly loaded extension registry.
    const selected = pi
      .getAllTools()
      .filter(
        (tool) =>
          tools.has(tool.name) &&
          (tool.exposure === undefined ||
            tool.exposure === "direct" ||
            tool.exposure === "model-only"),
      )
      .map((tool) => tool.name);
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...selected])]);
  });
  // Pi's tool result hook preserves the MCP error flag.
  pi.on("tool_result", (event) => {
    if (
      tools.has(event.toolName) &&
      event.details &&
      typeof event.details === "object" &&
      "isError" in event.details &&
      event.details.isError === true
    )
      return { isError: true };
  });
  // Connect and paginate tool lists in parallel so slow or unreachable servers
  // do not compound startup latency, then register tools in config order.
  const discovered = await Promise.all(
    servers.map(async (server) => {
      const label = JSON.stringify(server.name.slice(0, 128));
      let failure = `Could not connect to MCP server ${label}`;
      const client = new Client({ name: "lody-pi", version: "0.1.0" });
      try {
        const transport = createTransport(server);
        await client.connect(transport, { timeout: 30_000 });
        const listed: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
        let cursor: string | undefined;
        do {
          failure = `Could not list tools from MCP server ${label}`;
          const page = await client.listTools({ cursor });
          listed.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor);
        return { ok: true as const, server, label, client, listed };
      } catch (error) {
        await client.close().catch(() => undefined);
        // SDK errors can contain credentials, commands and endpoint URLs.
        if (
          error instanceof McpError &&
          error.code === ErrorCode.RequestTimeout
        )
          failure += " (request timed out)";
        return {
          ok: false as const,
          label,
          warning:
            failure +
            ". Skipped for this session; check the server configuration or deselect it.",
        };
      }
    }),
  );
  const skipped: string[] = [];
  for (const result of discovered) {
    if (!result.ok) {
      warnings.push(result.warning);
      skipped.push(result.label);
      continue;
    }
    const { server, label, client, listed } = result;
    let failure = `Could not register tools from MCP server ${label}`;
    try {
      // Validate every tool name before registering, so a conflict never leaves
      // partial tools or pollutes tool names for sibling servers.
      const pending: Array<{
        name: string;
        tool: (typeof listed)[number];
      }> = [];
      const pendingNames = new Set<string>();
      for (const tool of listed) {
        const name = `mcp_${server.name}_${tool.name}`.replace(
          /[^a-zA-Z0-9_-]/g,
          "_",
        );
        if (name.length > 64 || tools.has(name) || pendingNames.has(name)) {
          failure +=
            ": normalized tool names must be unique and at most 64 characters";
          throw new Error(failure);
        }
        pendingNames.add(name);
        pending.push({ name, tool });
      }
      for (const { name, tool } of pending) {
        tools.add(name);
        pi.registerTool({
          name,
          label: `${server.name}: ${tool.name}`,
          description: tool.description ?? tool.name,
          parameters: tool.inputSchema as ToolDefinition["parameters"],
          outputSchema,
          async execute(_id, args, signal) {
            // The SDK validates this schema but types the result as a compatibility union.
            const result = (await client.callTool(
              {
                name: tool.name,
                arguments: args as Record<string, unknown>,
              },
              CallToolResultSchema,
              { signal },
            )) as CallToolResult;
            const content = result.content.map((block) => {
              if (block.type !== "text" && block.type !== "image")
                throw new Error(
                  `Unsupported MCP content type: ${block.type}. Pi V1 supports text and images only.`,
                );
              return block;
            });
            if (result.structuredContent)
              content.push({
                type: "text",
                text: JSON.stringify(result.structuredContent),
              });
            return {
              content,
              details: { isError: result.isError === true },
              // Codemode receives structuredContent for tools with an output
              // schema; keep the MCP blocks so scripts can call image().
              structuredContent: z.json().parse({
                content: result.content,
                ...(result.structuredContent
                  ? { structuredContent: result.structuredContent }
                  : {}),
                isError: result.isError === true,
              }),
            };
          },
        });
      }
      clients.push(client);
    } catch {
      await client.close().catch(() => undefined);
      warnings.push(
        failure +
          ". Skipped for this session; check the server configuration or deselect it.",
      );
      skipped.push(label);
    }
  }
  if (skipped.length > 0) {
    const notice = `Unavailable MCP servers in this session: ${skipped.join(", ")}. Their tools were skipped during startup.`;
    pi.on("before_agent_start", (event) => ({
      systemPrompt: `${event.systemPrompt}\n\n${notice}`,
    }));
  }
  return warnings;
}
