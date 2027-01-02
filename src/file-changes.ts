import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";

const MAX_BYTES = 1024 * 1024;

export const fileChangeSchema = z.object({
  toolCallId: z.string(),
  /** The subagent that made the call, if one did. */
  taskId: z.string().optional(),
  path: z.string(),
  /** Null when the call created the file. */
  oldText: z.string().nullable(),
  newText: z.string(),
});
export type FileChange = z.infer<typeof fileChangeSchema>;

/** Null for a missing file, undefined for one a text diff cannot show. */
async function readText(path: string): Promise<string | null | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_BYTES) return undefined;
    const text = await readFile(path, "utf8");
    return text.includes("\0") ? undefined : text;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : undefined;
  }
}

/**
 * Reports what each edit and write did to its file. Pi's results cannot: write
 * does not say what it replaced. Only a hook inside Pi runs before the change.
 */
export function registerFileChanges(
  pi: ExtensionAPI,
  emit: (ctx: ExtensionContext, event: unknown) => void,
): void {
  const before = new Map<string, { path: string; oldText: string | null }>();
  pi.on("tool_call", async ({ toolCallId, toolName, input }, ctx) => {
    const { path } = input as { path?: unknown };
    if (!["edit", "write"].includes(toolName) || typeof path !== "string")
      return;
    const file = resolve(ctx.cwd, path);
    const oldText = await readText(file);
    if (oldText !== undefined) before.set(toolCallId, { path: file, oldText });
  });
  pi.on("tool_result", async ({ toolCallId, isError }, ctx) => {
    const change = before.get(toolCallId);
    before.delete(toolCallId);
    if (!change || isError) return;
    const newText = await readText(change.path);
    if (typeof newText === "string")
      emit(ctx, { type: "lody_file_change", toolCallId, ...change, newText });
  });
}
