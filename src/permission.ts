import type * as acp from "@agentclientprotocol/sdk";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

export const PERMISSION_CONFIG_ENV = "LODY_PI_PERMISSION_CONFIG";
export const PERMISSION_PREFIX = "lody-permission:";
export const PERMISSION_MODE_CONFIG_ID = "permission_mode";
export const PERMISSION_MODE_CATEGORY = "_permission";
export const PERMISSION_MODES = ["ask", "full-access"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const DEFAULT_PERMISSION_MODE: PermissionMode = "ask";

export const permissionModeSchema = z.enum(PERMISSION_MODES);

const permissionFileSchema = z.object({
  mode: permissionModeSchema,
});

export const permissionRequestPayloadSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()).optional(),
  parentToolCallId: z.string().min(1).optional(),
  subagentTaskId: z.string().min(1).optional(),
  subagentDescription: z.string().min(1).optional(),
});
export type PermissionRequestPayload = z.infer<
  typeof permissionRequestPayloadSchema
>;

export const PERMISSION_ALLOW_OPTION_ID = "allow_once";
export const PERMISSION_REJECT_OPTION_ID = "reject_once";

const PARENT_DIRECT_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "codemode",
  "questionnaire",
  "todo",
  "subagent",
]);

const CHILD_DIRECT_TOOLS = new Set(["read", "grep", "find", "ls", "codemode"]);

const MAX_INPUT_STRING_CHARS = 4096;
const MAX_INPUT_KEYS = 32;
const MAX_CONFIRM_TITLE_CHARS = 240;
const MAX_CONFIRM_DESCRIPTION_CHARS = 2000;

export function buildPermissionConfigOption(
  currentValue: PermissionMode,
): acp.SessionConfigOption {
  return {
    id: PERMISSION_MODE_CONFIG_ID,
    name: "Permission",
    description:
      "Controls whether side-effecting tool calls require approval before execution",
    category: PERMISSION_MODE_CATEGORY,
    type: "select",
    currentValue,
    options: [
      {
        value: "ask",
        name: "Ask",
        description:
          "Request approval before writing, editing, running commands, or calling external tools",
      },
      {
        value: "full-access",
        name: "Full Access",
        description: "Run tools directly without approval prompts",
      },
    ],
  };
}

export function writePermissionModeFile(
  filePath: string,
  mode: PermissionMode,
): void {
  const validated = permissionModeSchema.parse(mode);
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, JSON.stringify({ mode: validated }), {
      mode: 0o600,
    });
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      /* Temp file may not exist. */
    }
    throw error;
  }
}

/** Fail closed to `ask` when the runtime bridge file is absent or unreadable. */
export function readPermissionMode(): PermissionMode {
  const file = process.env[PERMISSION_CONFIG_ENV];
  if (!file) return DEFAULT_PERMISSION_MODE;
  try {
    const parsed = permissionFileSchema.safeParse(
      JSON.parse(readFileSync(file, "utf8")),
    );
    return parsed.success ? parsed.data.mode : DEFAULT_PERMISSION_MODE;
  } catch {
    return DEFAULT_PERMISSION_MODE;
  }
}

export function requiresToolPermission(
  toolName: string,
  scope: "parent" | "child",
): boolean {
  return !(scope === "parent" ? PARENT_DIRECT_TOOLS : CHILD_DIRECT_TOOLS).has(
    toolName,
  );
}

function truncateValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > MAX_INPUT_STRING_CHARS
      ? `${value.slice(0, MAX_INPUT_STRING_CHARS)}…`
      : value;
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (depth >= 3) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => truncateValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value).slice(0, MAX_INPUT_KEYS)) {
      result[key] = truncateValue(entry, depth + 1);
    }
    return result;
  }
  return String(value);
}

export function summarizePermissionInput(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const summarized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input).slice(0, MAX_INPUT_KEYS)) {
    summarized[key] =
      key === "path" && typeof value === "string"
        ? value
        : truncateValue(value, 0);
  }
  return summarized;
}

export function formatPermissionMessage(
  payload: PermissionRequestPayload,
): string {
  const input = payload.input ?? {};
  if (
    (payload.toolName === "bash" || payload.toolName === "powershell") &&
    typeof input.command === "string" &&
    input.command.trim()
  ) {
    return `Allow ${payload.toolName}: ${input.command.trim().slice(0, 240)}`;
  }
  if (typeof input.path === "string" && input.path.trim()) {
    return `Allow ${payload.toolName} on ${input.path.trim()}`;
  }
  return `Allow tool "${payload.toolName}"`;
}

export function buildAcpPermissionRequest(args: {
  sessionId: string;
  cwd: string;
  payload: PermissionRequestPayload;
  includeSubagentRunId: boolean;
}): acp.RequestPermissionRequest {
  const { sessionId, cwd, payload, includeSubagentRunId } = args;
  const input = payload.input ?? {};
  const resolvedPath =
    typeof input.path === "string" && input.path.trim()
      ? path.resolve(cwd, input.path)
      : undefined;
  const isCommand =
    payload.toolName === "bash" || payload.toolName === "powershell";
  const commandText =
    isCommand && typeof input.command === "string" && input.command.trim()
      ? input.command.trim()
      : undefined;
  const kind: acp.ToolKind = isCommand
    ? "execute"
    : payload.toolName === "read"
      ? "read"
      : payload.toolName === "edit" || payload.toolName === "write"
        ? "edit"
        : ["grep", "find", "ls"].includes(payload.toolName)
          ? "search"
          : "other";
  const toolCallId = payload.subagentTaskId
    ? `subagent:${payload.subagentTaskId}:${payload.toolCallId}`
    : payload.toolCallId;
  const title = commandText
    ? commandText.slice(0, 240)
    : resolvedPath
      ? `${payload.toolName} ${resolvedPath}`
      : payload.toolName;
  const descriptionParts: string[] = [];
  if (payload.subagentTaskId) {
    descriptionParts.push(
      payload.subagentDescription
        ? `Subagent (${payload.subagentDescription})`
        : "Subagent tool call",
    );
  }
  if (payload.parentToolCallId && !payload.subagentTaskId) {
    descriptionParts.push("Nested tool call");
  }
  const permissionMeta: Record<string, unknown> = {
    ...(descriptionParts.length > 0
      ? { description: descriptionParts.join(" · ") }
      : {}),
  };
  const lodyMeta: Record<string, unknown> = {
    ...(includeSubagentRunId && payload.subagentTaskId
      ? { subagentRunId: payload.subagentTaskId }
      : {}),
  };
  const meta: Record<string, unknown> = {
    ...(Object.keys(permissionMeta).length > 0
      ? { permission: permissionMeta }
      : {}),
    ...(Object.keys(lodyMeta).length > 0 ? { lody: lodyMeta } : {}),
  };
  return {
    sessionId,
    toolCall: {
      toolCallId,
      title,
      kind,
      status: "pending",
      ...(Object.keys(input).length > 0
        ? {
            rawInput: {
              ...input,
              ...(resolvedPath ? { file_path: resolvedPath } : {}),
              ...(typeof input.oldText === "string"
                ? { old_string: input.oldText }
                : {}),
              ...(typeof input.newText === "string"
                ? { new_string: input.newText }
                : {}),
            },
          }
        : {}),
      ...(resolvedPath ? { locations: [{ path: resolvedPath }] } : {}),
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
    ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
  };
}

export function buildAcpConfirmRequest(args: {
  sessionId: string;
  requestId: string;
  title?: string;
  message?: string;
}): acp.RequestPermissionRequest {
  const title = (args.title?.trim() || "Confirm").slice(
    0,
    MAX_CONFIRM_TITLE_CHARS,
  );
  const description = args.message
    ?.trim()
    .slice(0, MAX_CONFIRM_DESCRIPTION_CHARS);
  return {
    sessionId: args.sessionId,
    toolCall: {
      toolCallId: `confirm:${args.requestId}`,
      title,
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
        title,
        ...(description ? { description } : {}),
      },
    },
  };
}

/** Enforces Ask-mode tool approval inside Pi before any side-effecting tool executes. */
export function registerPermissionGuard(
  pi: ExtensionAPI,
  scope: "parent" | "child",
): void {
  pi.on("tool_call", async (event, ctx) => {
    if (readPermissionMode() === "full-access") return;
    if (!requiresToolPermission(event.toolName, scope)) return;
    if (ctx.signal?.aborted) {
      return {
        block: true,
        reason: `Permission request for "${event.toolName}" was cancelled`,
      };
    }
    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `Permission approval for "${event.toolName}" is unavailable without an interactive UI`,
      };
    }
    const payload: PermissionRequestPayload = {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      ...(event.input &&
      typeof event.input === "object" &&
      !Array.isArray(event.input)
        ? {
            input: summarizePermissionInput(
              event.input as Record<string, unknown>,
            ),
          }
        : {}),
      ...(event.parentToolCallId
        ? { parentToolCallId: event.parentToolCallId }
        : {}),
    };
    let confirmed = false;
    try {
      confirmed = await ctx.ui.confirm(
        PERMISSION_PREFIX + JSON.stringify(payload),
        formatPermissionMessage(payload),
        { signal: ctx.signal },
      );
    } catch {
      confirmed = false;
    }
    if (confirmed !== true || ctx.signal?.aborted) {
      return {
        block: true,
        reason: ctx.signal?.aborted
          ? `Permission request for "${event.toolName}" was cancelled`
          : `Permission denied for "${event.toolName}"`,
      };
    }
    return undefined;
  });
}
