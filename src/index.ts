import { StringEnum, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installLadder } from "./ladder.ts";
import { type Child, Manager, refTo } from "./manager.ts";
import { Strip, describe, drawn, registerView } from "./view.ts";
import { EFFORTS, type Effort, familyOf, isRouter } from "./models.ts";
import { type Became, type Details, REPORT_KEY, type Report, STOPS_ENV, depth } from "./protocol.ts";
import { keepReceipts } from "./receipts.ts";
import { type Ended, type Stop, endOfSummary, holding, isWhole, makerFor, parted, stopIn, stopsAfter, withStop } from "./stops.ts";
import { inert } from "./tags.ts";
import { isNested } from "./pass.ts";
import { Waits } from "./waits.ts";
import { guardWrites } from "./writes.ts";

/** Raised when a parked `Manager` of an older version cannot serve this one. */
const PARKED_VERSION = 6;
/** Longer than any reload takes, also on a busy host. */
const PARKED_MS = 10 * 60_000;
const PARKED = Symbol.for("subagents.parked");
const LOADED = Symbol.for("subagents.loaded");
const HELD = Symbol.for("subagents.held");

interface Slots {
  [PARKED]?: { version: number; manager: Manager; session?: string } | undefined;
  [LOADED]?: boolean;
  /** By the id of each session that this process had, in the order in which they were left. */
  [HELD]?: Map<string, Held>;
}
const slots = globalThis as Slots;

/** What a child's session knows of its stops, and the first entries of its history. A fork keeps those, so two sessions with one in common go back to the same history. */
interface Held {
  stops: Stop[];
  unanswered: boolean;
  roots: string[];
}

const rootsOf = ({ sessionManager }: ExtensionContext): string[] => sessionManager.getEntries().filter(({ parentId }) => !parentId).map(({ id }) => id);

/** What holds in the session that starts: what this process knows of it and of each session with the same history. A fork belongs to the session ahead of it, also where it begins without an entry. */
function heldIn(ctx: ExtensionContext, reason: string, given: Stop[]): Pick<Held, "stops" | "unanswered"> {
  const all = [...(slots[HELD] ?? [])];
  const [id, roots] = [ctx.sessionManager.getSessionId(), rootsOf(ctx)];
  const related = all.filter(([other, held], i) => other === id || held.roots.some((root) => roots.includes(root)) || (reason === "fork" && i === all.length - 1)).map(([, held]) => held);
  const own = slots[HELD]?.has(id) ? [] : given;
  const stops = related.flatMap((held) => held.stops).reduce<Stop[]>((known, stop) => (stop.kind === "over" ? [...known.filter(({ by }) => by !== stop.by), stop] : withStop(known, stop)), own);
  return { stops, unanswered: related.some(({ unanswered }) => unanswered) };
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });
/** A result on children. Its details name each by id, since a later child can take the name. */
const about = (value: string, children: Child[], became?: Became) => {
  const details: Details = { children: children.map(refTo), ...(became === undefined ? {} : { became }) };
  return { content: [{ type: "text" as const, text: value }], details };
};

/** Arguments that `Agent` tools of other packages take, each with the way to the same end here. */
const REFUSED = {
  schedule: "Agent has no schedule. Run wait_for with a timer, such as the command `sleep 1800`, and call Agent when it wakes you.",
  isolated: "Agent has no isolated. Name a role whose file has a short tools list; its subagent gets those tools alone.",
  max_turns: "Agent has no max_turns. Put the limit in the brief. To hold a subagent to a time, run wait_for with a timer and end it by steer_subagent with mode stop.",
};

/** pi hands arguments outside the schema on to the tool. A false or empty one asks for nothing. */
function refuse(params: Record<string, unknown>): void {
  const asked = Object.entries(REFUSED).filter(([name]) => params[name]);
  if (asked.length) throw new Error(`No subagent was started. ${asked.map(([, way]) => way).join(" ")}`);
}

function agentText(manager: Manager): string {
  const roles = [...manager.roles().roles.values()].map((r) => `- ${r.name}: ${r.description}`);
  return [
    "Start a subagent: a separate session that works on one brief and returns its last message. It sees the brief alone, so give every fact, path and limit it needs, and say what to report.",
    "The call returns at once and the result arrives by itself as a message; go on with other work, or end your turn. Several calls in one message run side by side.",
    "When results belong together, collect every report before you act on any. Calls of one message with run_in_background false come back together.",
    "Set thinking by the task: max for review, verification, proofs, math and a narrow research question; xhigh for building, judging and broad research; high or lower for a quick lookup.",
    "Give each file one owner. Work that would change the same files goes one after the other.",
    "For two or more separate lookups, start one scout each, which keeps what they read out of your context. Do a single quick lookup yourself.",
    "Name the SKILL.md path in the brief when it should follow a skill. To only wait for a command or a time, use wait_for.",
    "Roles:",
    ...roles,
  ].join("\n");
}

/** What a call that waited for `children` tells of them. Where it ended early, one that is through waits for its twin, so that their answers arrive together. */
function told(manager: Manager, call: string, children: Child[], early: boolean): string[] {
  const read = (child: Child): string => manager.read(child, { news: early, nested: isNested(call) });
  const atWork = children.filter((c) => c.state === "running" || c.state === "queued");
  if (!early || atWork.length === 0) return children.map(read);
  const [is, results] = [atWork.length === 1 ? "is" : "are", children.length === 1 ? "The result" : "The results of both"];
  return [...atWork.map(read), `The wait ended early, since one command of a subagent takes long. ${atWork.map((c) => c.name).join(" and ")} ${is} still at work. ${results} will arrive as a message.`];
}

/** `attend` waits for children to end and lets the strip name them meanwhile. True where it ended early. */
function registerAgentTools(pi: ExtensionAPI, manager: Manager, attend: (children: Child[], signal: AbortSignal | undefined) => Promise<boolean>): void {
  pi.registerTool({
    name: "Agent",
    ...drawn("Agent"),
    label: "Agent",
    description: agentText(manager),
    promptSnippet: "Start a subagent on a brief of its own",
    exposure: "direct",
    parameters: Type.Object({
      description: Type.String({ description: "What it does, in 3 to 6 words" }),
      prompt: Type.String({ description: "The whole brief" }),
      subagent_type: Type.Optional(Type.String({ description: "Role name. Default: worker" })),
      name: Type.Optional(Type.String({ description: "Name to reach it by later" })),
      model: Type.Optional(Type.String({ description: "Model name; the role has a default" })),
      thinking: Type.Optional(StringEnum(EFFORTS as Effort[], { description: "Effort level; the role has a default" })),
      against: Type.Optional(Type.String({ description: "Name of the subagent whose work this one checks; it then runs on another model family. With resume: the subagent whose answer is added to the prompt" })),
      pair: Type.Optional(Type.Boolean({ description: "Run the brief on two model families that do not see each other. Both answers arrive together" })),
      run_in_background: Type.Optional(Type.Boolean({ description: "Default true. False waits and returns the result here" })),
      resume: Type.Optional(Type.String({ description: "Name of a finished subagent to continue in its own session with this prompt" })),
      cwd: Type.Optional(Type.String({ description: "Working directory. Default: yours" })),
    }),
    async execute(call, params, signal) {
      refuse(params);
      let children: Child[];
      let notes: string[] = [];
      const asked = {
        call,
        ...(params.subagent_type === undefined ? {} : { role: params.subagent_type }),
        ...(params.name === undefined ? {} : { name: params.name }),
        ...(params.model === undefined ? {} : { model: params.model }),
        ...(params.thinking === undefined ? {} : { thinking: params.thinking as string }),
        ...(params.pair === undefined ? {} : { pair: params.pair }),
        ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
      };
      if (params.resume) {
        const child = manager.find(params.resume);
        if (child.state === "running" || child.state === "queued") throw new Error(`${child.name} is still at work. Use steer_subagent.`);
        notes = manager.resume(child, params.prompt, params.against === undefined ? undefined : manager.find(params.against), { ...asked, label: params.description });
        children = [child];
      } else {
        ({ children, notes } = manager.launch({ role: "worker", ...asked, prompt: params.prompt, label: params.description, ...(params.against === undefined ? {} : { against: params.against }) }));
      }
      if (params.run_in_background === false) {
        const early = await attend(children, signal);
        return about([...notes, ...told(manager, call, children, early)].join("\n"), children);
      }
      const started = children.map((child) => `${child.name} ${child.state === "queued" ? "is in line behind other subagents" : "has started"} (${child.role}, ${child.model}, ${child.effort}).`);
      return about([...started, "The result will arrive as a message.", ...notes].join("\n"), children);
    },
  });

  pi.registerTool({
    name: "steer_subagent",
    ...drawn("steer_subagent"),
    label: "Steer",
    description: "Send a subagent a message. A running one reads it at its next step; a finished one goes on in its session with it. mode now: drop its current step and read at once. mode stop: end it; its session can still be continued.",
    parameters: Type.Object({
      agent_id: Type.String({ description: "Name of the subagent" }),
      message: Type.String({ description: "The message, or the reason for a stop" }),
      mode: Type.Optional(StringEnum(["next", "now", "stop"], { description: "Default next" })),
    }),
    async execute(call, params) {
      const child = manager.find(params.agent_id);
      if (params.mode !== "stop") {
        const { became, words } = await manager.send(child, params.message, params.mode === "now", call);
        return about(words, [child], became);
      }
      if (child.state !== "running" && child.state !== "queued") return about(`${child.name} was not at work.`, [child]);
      await manager.stop(child, params.message);
      return about(manager.read(child), [child], "stopped");
    },
  });

  pi.registerTool({
    name: "get_subagent_result",
    ...drawn("get_subagent_result"),
    label: "Result",
    description: "Look at a subagent: what it is doing now, or its result. Without agent_id, list all. Results arrive by themselves; use this to check progress, to read one again, or with wait when nothing else can be done.",
    parameters: Type.Object({
      agent_id: Type.Optional(Type.String({ description: "Name of the subagent" })),
      wait: Type.Optional(Type.Boolean({ description: "Wait until it ends" })),
    }),
    async execute(call, params, signal) {
      if (params.agent_id === undefined) {
        const last = manager.list().slice(-40);
        return about(inert(last.map(describe).join("\n")) || "No subagent has been started.", last);
      }
      const child = manager.find(params.agent_id);
      const early = params.wait === true && (await attend([child], signal));
      return about(told(manager, call, [child], early).join("\n"), [child]);
    },
  });
}

function registerWait(pi: ExtensionAPI, waits: Waits): void {
  pi.registerTool({
    name: "wait_for",
    ...drawn("wait_for"),
    label: "Wait",
    description:
      "Run a shell command without a model and be woken when it ends, with its output. The call returns at once; end your turn or go on. Use it for a long build, a timer (sleep 1800), or a check: with every, the command runs again every so many seconds until it succeeds (exit code 0) or, with until change, until its output differs from the first run.",
    promptSnippet: "Wake up when a command ends, succeeds, or changes its output",
    parameters: Type.Object({
      command: Type.Optional(Type.String({ description: "Shell command" })),
      label: Type.Optional(Type.String({ description: "What you wait for, in a few words" })),
      every: Type.Optional(Type.Number({ description: "Seconds between runs, at least 5", minimum: 1 })),
      until: Type.Optional(StringEnum(["success", "change"], { description: "With every. Default success" })),
      minutes: Type.Optional(Type.Number({ description: "Wake after this long even if nothing happened, and end the command", exclusiveMinimum: 0 })),
      cancel: Type.Optional(Type.String({ description: "Id of a wait to cancel, in place of command" })),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (params.cancel) return text(inert(waits.cancel(params.cancel) ? `${params.cancel} is cancelled.` : `${params.cancel} is not running. Running: ${waits.list().join("; ") || "none"}.`));
      if (!params.command) return text(inert(waits.list().join("\n")) || "Nothing is being waited for.");
      const id = waits.start(
        {
          command: params.command,
          label: params.label ?? params.command.slice(0, 60),
          ...(params.every === undefined ? {} : { every: params.every }),
          ...(params.until === undefined ? {} : { until: params.until as "success" | "change" }),
          ...(params.minutes === undefined ? {} : { minutes: params.minutes }),
        },
        ctx,
      );
      return text(`${id} is running. You will be woken.`);
    },
  });
}

export default function subagents(pi: ExtensionAPI): void {
  const level = depth();
  // A child gets this file by `-e` and may find it a second time as an installed package.
  if (level > 0) {
    if (slots[LOADED]) return;
    slots[LOADED] = true;
    installLadder(pi);
    guardWrites(pi);
    // A reload brings this file again.
    pi.on("session_shutdown", () => void delete slots[LOADED]);
  }
  const parked = slots[PARKED];
  const kept = parked?.version === PARKED_VERSION ? parked.manager : undefined;
  if (kept) slots[PARKED] = undefined;
  const manager = kept ?? new Manager(getAgentDir());
  // A parked manager has the methods of the version that made it, and other packages rely on what the event of this version carries.
  if (kept) manager.roles = Manager.prototype.roles;
  let ui: ExtensionContext["ui"] | undefined;
  let reported = 0;
  let shown: string | undefined;
  let widget: Strip | undefined;
  let waits: Waits;
  /** True for a child behind a stop. Its model gets nothing more, so neither a wait nor a child of its own holds its result back. */
  let over = false;

  // Behind an abort a notice waits for the next message, and in a child that comes with its next pass. So it holds this one open no longer.
  const pending = (): number => (over ? 0 : manager.activeCount + waits.size + (manager.inbox.session === "held" ? 0 : manager.inbox.size));
  const show = (): void => {
    if (level > 0) {
      // A child that still waits must say so before it settles. A lower count waits for the end of a turn, when the run it caused is on the parent's record. Behind an abort no run follows.
      if (pending() > reported || manager.inbox.session === "held") report();
      return;
    }
    const parts = [manager.activeCount && `${manager.activeCount} subagent${manager.activeCount === 1 ? "" : "s"}`, waits.size && `${waits.size} wait${waits.size === 1 ? "" : "s"}`].filter(Boolean);
    const status = parts.length ? parts.join(", ") : undefined;
    // The strip says it in a terminal; the status line is for other front ends.
    if (widget) widget.update();
    else if (status !== shown) ui?.setStatus("subagents", (shown = status));
  };
  const tell = (word: Report): void => ui?.setStatus(REPORT_KEY, JSON.stringify(word));
  const report = (): void => {
    const count = pending();
    if (level === 0 || count === reported) return;
    reported = count;
    tell({ type: "pending", count });
  };
  if (level > 0) keepReceipts(pi, tell);
  waits = new Waits(manager.inbox, () => manager.folder(), show);

  const awaited: Child[] = [];
  const attend = async (children: Child[], signal: AbortSignal | undefined): Promise<boolean> => {
    awaited.push(...children);
    show();
    try {
      return (await Promise.all(children.map((child) => manager.wait(child, signal, children)))).includes(true);
    } finally {
      for (const child of children) awaited.splice(awaited.indexOf(child), 1);
      show();
    }
  };
  pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
    const { says } = parted(String((toolName === "Agent" ? args?.prompt : toolName === "steer_subagent" && args?.message) || ""));
    if (says !== undefined) manager.lines.set(toolCallId, says);
  });
  pi.on("tool_execution_end", ({ toolCallId }) => void manager.lines.delete(toolCallId));
  let stops: Stop[] = [];
  /** True while no whole answer has followed the last stop. */
  let unanswered = false;
  /**
   * The stop that keeps the record of this session from its model as it is now. In a child a harm and an end that nobody can name keep it from every model, and a
   * filter's stop from those of its own provider. A print run of the user's own asks for the provider of its model alone.
   */
  const held = ({ mode, model }: ExtensionContext): Stop | undefined => {
    if (!model || (level === 0 && mode !== "print" && mode !== "json")) return undefined;
    const maker = level > 0 ? makerFor(model, stops) : familyOf(model);
    return holding(level > 0 ? stops : stops.filter(({ by }) => by === maker), maker);
  };
  const stopped = (ctx: ExtensionContext): boolean => (level > 0 && unanswered) || held(ctx) !== undefined;
  const heard = (message: Ended): boolean => {
    const stop = stopIn(message);
    stops = stopsAfter(stops, message, [], stop);
    unanswered = stop !== undefined || (unanswered && !isWhole(message));
    return stop !== undefined;
  };
  pi.on("message_end", ({ message }) => void (message.role === "assistant" && heard(message as Ended)));
  pi.on("agent_end", ({ messages }, ctx) => {
    const [last, stop] = [messages.at(-1), held(ctx)];
    // Behind a filter's stop another extension may still change the model ahead of its next request.
    if (stop && last?.role === "assistant" && (isRetryableAssistantError(last) || (level > 0 && stop.kind !== "filter"))) ctx.abort();
  });
  if (level > 0) {
    const cancels = (_event: unknown, ctx: ExtensionContext) => (held(ctx) ? { cancel: true } : undefined);
    // A router can ask its own models between `turn_start` and `context`.
    pi.on("turn_start", (_event, ctx) => void (ctx.model && isRouter(ctx.model) && held(ctx) && ctx.abort()));
    // `context` fires just before each request, after any model change.
    pi.on("context", (_event, ctx) => void (held(ctx) && ctx.abort()));
    // Another extension can change the model before `session_compact_failed` fires.
    let asked: ExtensionContext["model"];
    pi.on("session_before_compact", (event, ctx) => ((asked = ctx.model), cancels(event, ctx)));
    pi.on("session_before_tree", ({ preparation }, ctx) => (preparation.userWantsSummary ? cancels(preparation, ctx) : undefined));
    pi.on("cache_warming_decision", (_event, ctx) => (held(ctx) ? { action: "stop" as const } : undefined));
    pi.on("session_compact_failed", ({ errorMessage = "" }) => {
      const said = /^[\w -]+ failed: (?:Turn prefix s|S)ummarization failed: ([^]+)$/.exec(errorMessage)?.[1];
      if (said === undefined || !asked) return;
      const end = endOfSummary(said, asked);
      if (heard(end)) tell({ type: "summary", end });
    });
    pi.on("session_shutdown", (_event, ctx) => {
      const held = (slots[HELD] ??= new Map<string, Held>());
      const id = ctx.sessionManager.getSessionId();
      held.delete(id);
      held.set(id, { stops, unanswered, roots: rootsOf(ctx) });
    });
  }
  if (level < manager.config.maxDepth) registerAgentTools(pi, manager, attend);
  registerWait(pi, waits);
  if (level === 0) registerView(pi, manager, waits, manager.config.key);

  pi.on("session_start", (event, ctx) => {
    ui = ctx.ui;
    if (level > 0) {
      const [, id, known = "[]"] = /^(\S+) (.+)$/.exec(process.env[STOPS_ENV] ?? "") ?? [];
      // What the parent knows is about the session that it started alone.
      ({ stops, unanswered } = heldIn(ctx, event.reason, id === ctx.sessionManager.getSessionId() ? (JSON.parse(known) as Stop[]) : []));
    }
    if (level === 0 && ctx.mode === "tui") {
      widget = new Strip(ctx.ui, () => ({
        children: manager.list(),
        waits: waits.list(),
        ready: manager.inbox.size,
        session: manager.inbox.session,
        awaited: awaited.filter((c) => c.state === "running" || c.state === "queued"),
        key: manager.screenSeen ? "" : manager.config.key,
        now: Date.now(),
      }));
    }
    const former = slots[PARKED];
    // One process can hold several sessions, and only the one that reloads takes what it parked.
    if (former && event.reason === "reload" && (former.session ?? ctx.sessionManager.getSessionId()) === ctx.sessionManager.getSessionId()) {
      slots[PARKED] = undefined;
      manager.inherit(former.manager);
      void former.manager.close();
    }
    manager.bind(pi, ctx);
    manager.onChange = show;
    if (level > 0) manager.onUsage = (usage) => tell({ type: "usage", usage });
    if (level > 0) manager.onReceipt = tell;
    manager.restore(ctx, event.reason);
    if (level === 0 && manager.problems.length && ctx.hasUI) ctx.ui.notify(`subagents:\n${manager.problems.join("\n")}`, "warning");
    show();
  });
  pi.on("session_shutdown", async (event, ctx) => {
    manager.onChange = () => {};
    widget?.close();
    if (event.reason === "reload") {
      waits.close("the extensions were reloaded");
      manager.unbind();
      // What another session parked has no way back from here on.
      void slots[PARKED]?.manager.close();
      const own = { version: PARKED_VERSION, manager, session: ctx.sessionManager.getSessionId() };
      slots[PARKED] = own;
      // A reload that never comes to its end leaves no child at work.
      setTimeout(() => {
        if (slots[PARKED] !== own) return;
        slots[PARKED] = undefined;
        void manager.close();
      }, PARKED_MS).unref();
      return;
    }
    waits.close();
    await manager.close();
    manager.unbind();
  });

  const { inbox } = manager;
  pi.on("input", (event) => {
    if (event.source === "extension") return;
    if (level === 0) stops = [];
    inbox.userSpoke();
  });
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") return undefined;
    inbox.userSpoke();
    const message = inbox.take();
    return message && { message };
  });
  pi.on("agent_start", () => {
    over = false;
    inbox.started();
    show();
  });
  pi.on("turn_end", (event) => {
    inbox.stepEnded();
    report();
    if ((event.message as { stopReason?: string }).stopReason !== "toolUse") return undefined;
    const message = inbox.take();
    return message && { entries: [...event.entries, { type: "custom_message" as const, ...message }] };
  });
  pi.on("agent_before_settle", async (event, ctx) => {
    if (stopped(ctx)) return undefined;
    // A print run ends its process when it settles, so it stays until its children and waits are through, unless a next request is there that can run: a
    // queued one, or one that an earlier handler asks for.
    const goesOn = (): boolean => ctx.hasPendingMessages() || (event.continue && event.context.canContinue);
    if (ctx.mode === "print" || ctx.mode === "json") while (!goesOn() && inbox.size === 0 && manager.activeCount + waits.size > 0) await new Promise((resolve) => setTimeout(resolve, 100));
    const message = inbox.take();
    return message && { entries: [...event.entries, { type: "custom_message" as const, ...message }], continue: true };
  });
  pi.on("agent_settled", (event, ctx) => {
    over = level > 0 && stopped(ctx);
    inbox.settled(event.aborted || stopped(ctx));
    report();
    show();
  });
}
