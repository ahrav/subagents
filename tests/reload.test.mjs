// Two sessions in one process, by the hands of pi that this package takes. No pi process runs here.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import subagents from "../src/index.ts";

const PARKED = Symbol.for("subagents.parked");

/** A session with this package loaded. `start` loads it, as pi does at the start and at a reload. */
const session = (cwd, id) => {
  const got = [];
  const lookups = [];
  let handlers;
  let tools;
  const ctx = {
    cwd, mode: "rpc", hasUI: false, isIdle: () => true, isProjectTrusted: () => false, hasPendingMessages: () => false, ui: { setStatus() {} }, getContextUsage: () => undefined,
    sessionManager: { getHeader: () => ({ id }), getSessionId: () => id, getBranch: () => [], getEntries: () => [], getSessionFile: () => undefined },
    executeTool: (_tool, _args, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ result: { content: [], details: {} }, isError: true }), { once: true })),
  };
  const emit = (name, event) => handlers.get(name)?.(event, ctx);
  const start = (reason) => {
    handlers = new Map();
    tools = new Map();
    subagents({ events: { emit: (name, event) => void (name === "subagents:roles" && lookups.push(event.ctx)), on() {} }, on: (name, handler) => handlers.set(name, handler), registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage: (message) => got.push(message) });
    return emit("session_start", { reason });
  };
  const wait = (label) => tools.get("wait_for").execute("w", { command: "true", label }, undefined, undefined, ctx);
  const told = async () => {
    const next = await emit("before_agent_start", { messageType: "user" });
    return [...got, next?.message].filter(Boolean).map((m) => m.content).join("\n");
  };
  return { ctx, lookups, emit, start, wait, told };
};

const inFolder = (name, body) => test(name, async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "subagents-reload-"));
  try {
    await body(cwd);
  } finally {
    globalThis[PARKED] = undefined;
    rmSync(cwd, { recursive: true, force: true });
  }
});

inFolder("a session that starts while another one reloads to another version leaves it its notices", async (cwd) => {
  const [a, b] = [session(cwd, "a"), session(cwd, "b")];
  a.start("startup");
  a.emit("agent_settled", { aborted: true });
  await a.wait("the wait of a");
  await a.emit("session_shutdown", { reason: "reload" });
  globalThis[PARKED].version = 0;
  b.start("startup");
  assert.doesNotMatch(await b.told(), /the wait of a/);
  a.start("reload");
  assert.match(await a.told(), /the wait of a/);
  assert.equal(globalThis[PARKED], undefined);
  for (const one of [a, b]) await one.emit("session_shutdown", { reason: "quit" });
});

inFolder("a reload of another session takes nothing that this one parked", async (cwd) => {
  const [a, b] = [session(cwd, "a"), session(cwd, "b")];
  a.start("startup");
  a.emit("agent_settled", { aborted: true });
  await a.wait("the wait of a");
  await a.emit("session_shutdown", { reason: "reload" });
  globalThis[PARKED].version = 0;
  b.start("reload");
  assert.doesNotMatch(await b.told(), /the wait of a/);
  a.start("reload");
  assert.match(await a.told(), /the wait of a/);
  for (const one of [a, b]) await one.emit("session_shutdown", { reason: "quit" });
});

inFolder("a manager that an older version parked names the session in its lookups of roles", async (cwd) => {
  const a = session(cwd, "a");
  a.start("startup");
  await a.emit("session_shutdown", { reason: "reload" });
  const { manager } = globalThis[PARKED];
  // The older version sent an array without the session.
  const older = { roles() { this.pi?.events.emit("subagents:roles", []); return { roles: new Map(), refused: [], problems: [] }; } };
  Object.setPrototypeOf(manager, Object.setPrototypeOf(older, Object.getPrototypeOf(manager)));
  a.lookups.length = 0;
  a.start("reload");
  assert.ok(a.lookups.length > 0 && a.lookups.every((ctx) => ctx === a.ctx));
  await a.emit("session_shutdown", { reason: "quit" });
});
