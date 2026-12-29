import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_ALLOW_OPTION_ID,
  PERMISSION_CONFIG_ENV,
  PERMISSION_PREFIX,
  PERMISSION_REJECT_OPTION_ID,
  buildAcpConfirmRequest,
  readPermissionMode,
  registerPermissionGuard,
  requiresToolPermission,
  writePermissionModeFile,
} from "../src/permission.js";

const tempDirs: string[] = [];
const previousEnv = process.env[PERMISSION_CONFIG_ENV];

afterEach(() => {
  if (previousEnv === undefined) delete process.env[PERMISSION_CONFIG_ENV];
  else process.env[PERMISSION_CONFIG_ENV] = previousEnv;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function withPermissionFile(mode: "ask" | "full-access" | string): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-perm-test-"));
  tempDirs.push(dir);
  const file = join(dir, "permission.json");
  if (mode === "ask" || mode === "full-access") {
    writePermissionModeFile(file, mode);
  } else {
    writeFileSync(file, mode);
  }
  process.env[PERMISSION_CONFIG_ENV] = file;
  return file;
}

describe("permission policy", () => {
  it("fails closed to ask when the bridge file is missing, unreadable, or malformed", () => {
    delete process.env[PERMISSION_CONFIG_ENV];
    expect(readPermissionMode()).toBe(DEFAULT_PERMISSION_MODE);

    process.env[PERMISSION_CONFIG_ENV] = join(
      tmpdir(),
      "does-not-exist-pi-perm.json",
    );
    expect(readPermissionMode()).toBe("ask");

    withPermissionFile("not json");
    expect(readPermissionMode()).toBe("ask");

    withPermissionFile(JSON.stringify({ mode: "unknown" }));
    expect(readPermissionMode()).toBe("ask");

    const file = withPermissionFile("full-access");
    expect(readPermissionMode()).toBe("full-access");
    writePermissionModeFile(file, "ask");
    expect(readPermissionMode()).toBe("ask");
  });

  it("classifies read-only and packaged tools separately for parent and child scopes", () => {
    for (const tool of ["read", "grep", "find", "ls", "codemode"]) {
      expect(requiresToolPermission(tool, "parent")).toBe(false);
      expect(requiresToolPermission(tool, "child")).toBe(false);
    }
    for (const tool of ["questionnaire", "todo", "subagent"]) {
      expect(requiresToolPermission(tool, "parent")).toBe(false);
      expect(requiresToolPermission(tool, "child")).toBe(true);
    }
    for (const tool of [
      "write",
      "edit",
      "bash",
      "powershell",
      "mcp_server_tool",
      "custom_extension_tool",
    ]) {
      expect(requiresToolPermission(tool, "parent")).toBe(true);
      expect(requiresToolPermission(tool, "child")).toBe(true);
    }
  });

  it("enforces Ask approval in tool_call and bypasses prompts in Full Access", async () => {
    const file = withPermissionFile("ask");
    let handler!: (event: unknown, ctx: unknown) => Promise<unknown>;
    const pi = {
      on: vi.fn((event: string, fn: typeof handler) => {
        if (event === "tool_call") handler = fn;
      }),
    } as unknown as ExtensionAPI;
    registerPermissionGuard(pi, "parent");

    const confirm = vi.fn(async () => true);
    const ctx = { hasUI: true, ui: { confirm }, signal: undefined };

    // Read-only and questionnaire run directly without confirm.
    expect(
      await handler(
        {
          type: "tool_call",
          toolCallId: "t1",
          toolName: "read",
          input: { path: "a.txt" },
        },
        ctx,
      ),
    ).toBeUndefined();
    expect(
      await handler(
        {
          type: "tool_call",
          toolCallId: "t2",
          toolName: "questionnaire",
          input: { questions: [] },
        },
        ctx,
      ),
    ).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();

    // Side-effecting nested codemode write prompts and allows on confirm=true.
    expect(
      await handler(
        {
          type: "tool_call",
          toolCallId: "c1/1",
          parentToolCallId: "c1",
          toolName: "write",
          input: { path: "out.txt", content: "hi" },
        },
        ctx,
      ),
    ).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    const [title] = confirm.mock.calls[0] as [string];
    expect(title.startsWith(PERMISSION_PREFIX)).toBe(true);
    expect(JSON.parse(title.slice(PERMISSION_PREFIX.length))).toMatchObject({
      toolCallId: "c1/1",
      parentToolCallId: "c1",
      toolName: "write",
      input: { path: "out.txt", content: "hi" },
    });

    // Deny blocks execution.
    confirm.mockResolvedValueOnce(false);
    expect(
      await handler(
        {
          type: "tool_call",
          toolCallId: "t3",
          toolName: "bash",
          input: { command: "echo hi" },
        },
        ctx,
      ),
    ).toMatchObject({ block: true });

    // Error/disconnect during confirm blocks execution.
    confirm.mockRejectedValueOnce(new Error("transport closed"));
    expect(
      await handler(
        {
          type: "tool_call",
          toolCallId: "t4",
          toolName: "mcp_demo_run",
          input: {},
        },
        ctx,
      ),
    ).toMatchObject({ block: true });

    // Missing UI fails closed.
    expect(
      await handler(
        {
          type: "tool_call",
          toolCallId: "t5",
          toolName: "edit",
          input: { path: "a.ts" },
        },
        { hasUI: false, ui: { confirm }, signal: undefined },
      ),
    ).toMatchObject({ block: true });

    // Already-aborted signal fails closed without confirming.
    const controller = new AbortController();
    controller.abort();
    const callsBefore = confirm.mock.calls.length;
    expect(
      await handler(
        {
          type: "tool_call",
          toolCallId: "t6",
          toolName: "write",
          input: { path: "a.ts", content: "x" },
        },
        { hasUI: true, ui: { confirm }, signal: controller.signal },
      ),
    ).toMatchObject({ block: true });
    expect(confirm).toHaveBeenCalledTimes(callsBefore);

    // Switching to full-access bypasses confirmation immediately.
    writePermissionModeFile(file, "full-access");
    expect(
      await handler(
        {
          type: "tool_call",
          toolCallId: "t7",
          toolName: "bash",
          input: { command: "echo direct" },
        },
        ctx,
      ),
    ).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(callsBefore);
  });

  it("builds a standard ACP permission request for plain extension confirm dialogs", () => {
    expect(
      buildAcpConfirmRequest({
        sessionId: "sess-1",
        requestId: "req-1",
        title: "Deploy to production?",
        message: "This changes production Kubernetes manifests.",
      }),
    ).toEqual({
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "confirm:req-1",
        title: "Deploy to production?",
        kind: "other",
        status: "pending",
      },
      options: [
        {
          optionId: PERMISSION_ALLOW_OPTION_ID,
          name: "Allow",
          kind: "allow_once",
        },
        {
          optionId: PERMISSION_REJECT_OPTION_ID,
          name: "Deny",
          kind: "reject_once",
        },
      ],
      _meta: {
        permission: {
          title: "Deploy to production?",
          description: "This changes production Kubernetes manifests.",
        },
      },
    });

    const fallback = buildAcpConfirmRequest({
      sessionId: "sess-1",
      requestId: "req-2",
      title: "   ",
      message: "   ",
    });
    expect(fallback.toolCall.title).toBe("Confirm");
    expect(fallback._meta).toEqual({
      permission: { title: "Confirm" },
    });

    const bounded = buildAcpConfirmRequest({
      sessionId: "sess-1",
      requestId: "req-3",
      title: "t".repeat(400),
      message: "m".repeat(3000),
    });
    expect(bounded.toolCall.title).toHaveLength(240);
    expect(
      (bounded._meta as { permission: { title: string; description: string } })
        .permission,
    ).toEqual({
      title: "t".repeat(240),
      description: "m".repeat(2000),
    });
  });
});
