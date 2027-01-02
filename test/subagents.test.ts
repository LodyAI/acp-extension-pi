import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { PI_PATH_ENV } from "../src/launch.js";
import { PERMISSION_PREFIX } from "../src/permission.js";
import { registerSubagents } from "../src/subagents.js";

type SubagentTool = ToolDefinition & {
  execute: (
    parentToolCallId: string,
    input: unknown,
    signal: AbortSignal | undefined,
    update: unknown,
    ctx: ExtensionContext,
  ) => Promise<unknown>;
};

// A fake Pi RPC peer that records argv and JSONL stdin commands, optionally
// exercises permission/dialog requests, then exits on stdin EOF.
function createRpcShim(directory: string, scriptBody?: string): string {
  const defaultBody = `
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const received = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  received.push(cmd);
  if (cmd.type === "prompt") {
    console.log(JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } }));
    console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "worker", model: "actual", thinkingLevel: "off" } }));
    console.log(JSON.stringify({ type: "agent_settled" }));
  }
});
rl.on("close", () => {
  writeFileSync(process.env.RECORDER_OUT, JSON.stringify({ argv: process.argv.slice(2), received }));
});
`;
  writeFileSync(join(directory, "recorder.mjs"), scriptBody ?? defaultBody);

  if (process.platform === "win32") {
    const shimPath = join(directory, "recorder.cmd");
    writeFileSync(
      shimPath,
      `@echo off\r\n"${process.execPath}" "%~dp0recorder.mjs" %*\r\n`,
    );
    return shimPath;
  }

  const shimPath = join(directory, "recorder.sh");
  writeFileSync(
    shimPath,
    `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/recorder.mjs" "$@"\n`,
  );
  chmodSync(shimPath, 0o755);
  return shimPath;
}

async function runSubagent(
  input: Record<string, unknown>,
  options: {
    scriptBody?: string;
    hasUI?: boolean;
    confirm?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "subagent-test-"));
  const shimPath = createRpcShim(directory, options.scriptBody);
  const outputPath = join(directory, "record.json");

  let tool: SubagentTool | undefined;
  const pi = {
    on: vi.fn(),
    registerTool: vi.fn((definition: SubagentTool) => {
      tool = definition;
    }),
    getThinkingLevel: () => "medium",
  } as unknown as ExtensionAPI;
  const events: unknown[] = [];
  registerSubagents(pi, (_ctx, event) => events.push(event));

  const previousPath = process.env[PI_PATH_ENV];
  const previousOut = process.env.RECORDER_OUT;
  process.env[PI_PATH_ENV] = shimPath;
  process.env.RECORDER_OUT = outputPath;
  try {
    await tool!.execute("call-1", input, undefined, undefined, {
      hasUI: options.hasUI ?? true,
      ui: {
        confirm: options.confirm ?? vi.fn(async () => false),
      },
      model: { provider: "test", id: "model" },
      modelRegistry: {
        getAvailable: () => [
          { provider: "test", id: "model" },
          { provider: "other", id: "vendor/large" },
          ...Array.from({ length: 25 }, (_, i) => ({
            provider: "bulk",
            id: `m${i}`,
          })),
        ],
      },
      cwd: directory,
    } as unknown as ExtensionContext);
    const recorded = JSON.parse(readFileSync(outputPath, "utf8")) as {
      argv: string[];
      received: Record<string, unknown>[];
    };
    return {
      ...recorded,
      events,
    };
  } finally {
    if (previousPath === undefined) delete process.env[PI_PATH_ENV];
    else process.env[PI_PATH_ENV] = previousPath;
    if (previousOut === undefined) delete process.env.RECORDER_OUT;
    else process.env.RECORDER_OUT = previousOut;
  }
}

const modelArg = (argv: string[]) => argv[argv.indexOf("--model") + 1];

describe("registerSubagents", () => {
  it("passes the raw task text to the child RPC process without shell interpolation", async () => {
    const task = "Please explain why %PATH% is different here & echo PWNED";
    const { argv, received } = await runSubagent({ task, description: "test" });
    expect(argv).toContain("--mode");
    expect(argv).toContain("rpc");
    expect(received).toContainEqual(
      expect.objectContaining({ type: "prompt", message: task }),
    );
    expect(modelArg(argv)).toBe("test/model");
  });

  it("runs the child on an explicitly selected available model", async () => {
    const { argv, events } = await runSubagent({
      task: "review",
      description: "test",
      model: "other/vendor/large",
    });
    expect(modelArg(argv)).toBe("other/vendor/large");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "lody_subagent_configuration",
        modelId: "worker/actual",
        reasoningEffort: "off",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "lody_subagent",
        event: "started",
        task: expect.objectContaining({ modelId: "other/vendor/large" }),
      }),
    );
  });

  it("rejects an unavailable model before launching a child", async () => {
    await expect(
      runSubagent({
        task: "review",
        description: "test",
        model: "test/missing",
      }),
    ).rejects.toThrow(
      'Model "test/missing" is not an available provider/model-id. Available test models: model',
    );
    await expect(
      runSubagent({ task: "review", description: "test", model: "missing" }),
    ).rejects.toThrow("Available providers: test, other, bulk");
    await expect(
      runSubagent({ task: "review", description: "test", model: "bulk/x" }),
    ).rejects.toThrow(/: m0, m1, .*, m19 and 5 more$/);
  });

  it("forwards a child's file changes under its own task, and nothing else it says", async () => {
    const change = {
      type: "lody_file_change",
      toolCallId: "write-1",
      path: "/work/a.ts",
      oldText: null,
      newText: "new",
    };
    const notify = (event: unknown) =>
      `console.log(JSON.stringify({ type: "extension_ui_request", id: "n", method: "notify", message: ${JSON.stringify("lody-rpc:" + JSON.stringify(event))} }));`;
    const { events } = await runSubagent(
      { task: "write", description: "Write" },
      {
        scriptBody: `
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  ${notify(change)}
  ${notify({ type: "lody_not_ready" })}
  console.log(JSON.stringify({ type: "agent_settled" }));
});
rl.on("close", () => writeFileSync(process.env.RECORDER_OUT, "{}"));
`,
      },
    );
    const types = (events as { type: string }[]).map(({ type }) => type);
    expect(types).not.toContain("lody_not_ready");
    expect(events).toContainEqual({ ...change, taskId: expect.any(String) });
  });

  it("bridges child permission requests to parent confirmation and cancels non-permission dialogs", async () => {
    const scriptBody = `
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const received = [];
const rl = readline.createInterface({ input: process.stdin });
let seenResponses = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  received.push(cmd);
  if (cmd.type === "prompt") {
    console.log(JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } }));
    console.log(JSON.stringify({
      type: "extension_ui_request",
      id: "child-perm-allow",
      method: "confirm",
      title: ${JSON.stringify(PERMISSION_PREFIX)} + JSON.stringify({ toolCallId: "c1", toolName: "write", input: { path: "out.txt" } }),
      message: "Allow write on out.txt",
    }));
    console.log(JSON.stringify({
      type: "extension_ui_request",
      id: "child-perm-deny",
      method: "confirm",
      title: ${JSON.stringify(PERMISSION_PREFIX)} + JSON.stringify({ toolCallId: "c2", toolName: "bash", input: { command: "rm -rf ." } }),
      message: "Allow bash",
    }));
    console.log(JSON.stringify({
      type: "extension_ui_request",
      id: "child-question",
      method: "input",
      title: "Not allowed in subagent",
    }));
  } else if (cmd.type === "extension_ui_response") {
    seenResponses += 1;
    if (seenResponses === 3) {
      console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "worker", model: "actual", thinkingLevel: "off" } }));
      console.log(JSON.stringify({ type: "agent_settled" }));
    }
  }
});
rl.on("close", () => {
  writeFileSync(process.env.RECORDER_OUT, JSON.stringify({ argv: process.argv.slice(2), received }));
});
`;
    const confirm = vi.fn(async (title: string) => {
      const payload = JSON.parse(title.slice(PERMISSION_PREFIX.length)) as {
        toolCallId: string;
        subagentTaskId?: string;
        subagentDescription?: string;
      };
      expect(payload.subagentTaskId).toBeTruthy();
      expect(payload.subagentDescription).toBe("Edit files");
      return payload.toolCallId === "c1";
    });
    const { received } = await runSubagent(
      { task: "do work", description: "Edit files" },
      { scriptBody, confirm },
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(received).toContainEqual({
      type: "extension_ui_response",
      id: "child-perm-allow",
      confirmed: true,
    });
    expect(received).toContainEqual({
      type: "extension_ui_response",
      id: "child-perm-deny",
      cancelled: true,
    });
    expect(received).toContainEqual({
      type: "extension_ui_response",
      id: "child-question",
      cancelled: true,
    });
  });
});
