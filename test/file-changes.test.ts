import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEditToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { registerFileChanges } from "../src/file-changes.js";

let cwd: string;
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "file-changes-")));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

/** Runs Pi's own tool between the hooks, as Pi does. */
function setup() {
  const hooks = new Map<string, Function>();
  const events: any[] = [];
  registerFileChanges(
    { on: (name: string, hook: Function) => hooks.set(name, hook) } as any,
    (_ctx, event) => events.push(event),
  );
  const tools: Record<string, any> = {
    edit: createEditToolDefinition(cwd),
    write: createWriteToolDefinition(cwd),
  };
  return async (toolName: string, input: any) => {
    const call = { toolCallId: "call", toolName, input };
    await hooks.get("tool_call")!(call, { cwd });
    const isError = await tools[toolName]
      .execute("call", input, undefined, undefined, { cwd })
      .then(
        () => false,
        () => true,
      );
    await hooks.get("tool_result")!({ ...call, isError }, { cwd });
    return events.splice(0);
  };
}

it.each([
  ["several replacements", "one\ntwo\nthree\n", { one: "1", three: "3" }],
  ["a deletion", "one\ntwo\n", { "two\n": "" }],
  ["Windows line endings and a BOM", "\ufeffone\r\ntwo\r\n", { one: "1" }],
])("reports an edit with %s", async (_name, oldText, replacements) => {
  const run = setup();
  const path = join(cwd, "a.txt");
  writeFileSync(path, oldText);
  const edits = Object.entries(replacements).map(([from, to]) => ({
    oldText: from,
    newText: to,
  }));
  const events = await run("edit", { path: "a.txt", edits });
  const newText = readFileSync(path, "utf8");
  expect(newText).not.toBe(oldText);
  expect(events).toEqual([
    { type: "lody_file_change", toolCallId: "call", path, oldText, newText },
  ]);
});

it("tells a created file from an overwritten one", async () => {
  const run = setup();
  const write = (content: string) => run("write", { path: "a.txt", content });
  expect(await write("one")).toMatchObject([{ oldText: null, newText: "one" }]);
  expect(await write("two")).toMatchObject([
    { oldText: "one", newText: "two" },
  ]);
});

it("stays silent when nothing changed or text cannot show it", async () => {
  const run = setup();
  writeFileSync(join(cwd, "a.txt"), "one");
  writeFileSync(join(cwd, "binary"), "\0");
  writeFileSync(join(cwd, "large"), "x".repeat(1024 * 1024 + 1));
  const edits = [{ oldText: "missing", newText: "x" }];
  expect(await run("edit", { path: "a.txt", edits })).toEqual([]);
  expect(await run("write", { path: "binary", content: "x" })).toEqual([]);
  expect(await run("write", { path: "large", content: "x" })).toEqual([]);
});
