import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { DEFAULTS, loadConfig, parseConfig } from "../src/config.ts";
import { judge, wantsLine } from "../src/pass.ts";
import { shareOf } from "../src/inbox.ts";
import { shorten } from "../src/manager.ts";
import { loadRoles, parseRole } from "../src/roles.ts";
import { planTools } from "../src/tools.ts";

test("a wrong or unknown setting keeps the default and is named", () => {
  const { config, problems } = parseConfig(JSON.stringify({ maxConcurrent: 0, extensions: ["a"], timeout: 5, stallMinutes: 3 }), "f");
  assert.deepEqual(config, { ...DEFAULTS, extensions: ["a"], stallMinutes: 3 });
  assert.deepEqual(problems, ['f: "maxConcurrent" must be a whole number from 1', 'f: unknown key "timeout"']);
  for (const [text, blocked] of [["{", true], ["[]", true], ['{"extensions":"none"}', true], ['{"maxDepth":0}', false]]) {
    const loaded = parseConfig(text, "f");
    assert.equal(loaded.problems.length, 1);
    assert.equal(loaded.blocked, blocked ? loaded.problems[0] : undefined, text);
  }
});

test("settings that are there and cannot be read are named; without a file nothing is", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  assert.deepEqual(loadConfig(dir), { config: DEFAULTS, problems: [] });
  fs.mkdirSync(path.join(dir, "subagents.json"));
  assert.match(loadConfig(dir).blocked, /subagents\.json cannot be read: EISDIR/);
});

test("a role file keeps its models, level, tools and prompt", () => {
  const role = parseRole("---\nname: r\ndescription: d\nmodel: a/b:high, c\nthinking: max\nfamily: other\ntools: read, mcp:s/t\nprompt_mode: replace\n---\nBody", "r.md");
  assert.deepEqual([role.models, role.thinking, role.family, role.tools, role.promptMode, role.prompt], [["a/b:high", "c"], "max", "other", ["read", "mcp:s/t"], "replace", "Body"]);
  assert.throws(() => parseRole("---\nname: r\n---\n", "r.md"), /needs a description/);
  assert.throws(() => parseRole("---\ndescription: d\nthinking: huge\n---\n", "r.md"), /not a level/);
});

test("of two roles with one name the later place wins, and a project counts when it is trusted", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-roles-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const places = { user: "agent/agents", shared: "work/.agents/agents", own: "work/.pi/agents" };
  for (const [place, names] of [["user", ["worker", "a", "b", "c"]], ["shared", ["b", "c"]], ["own", ["c"]]]) {
    fs.mkdirSync(path.join(dir, places[place]), { recursive: true });
    for (const name of names) fs.writeFileSync(path.join(dir, places[place], `${name}.md`), `---\ndescription: ${place}\n---\n`);
  }
  const found = (trusted) => {
    const { roles, problems } = loadRoles(path.join(dir, "agent"), path.join(dir, "work"), trusted);
    assert.deepEqual(problems, []);
    return ["worker", "a", "b", "c"].map((name) => roles.get(name).description);
  };
  assert.deepEqual(found(true), ["user", "user", "shared", "own"]);
  assert.deepEqual(found(false), ["user", "user", "user", "user"]);
});

const host = (tools, skills = []) => ({ getAllTools: () => Object.entries(tools).map(([name, path]) => ({ name, sourceInfo: { path } })), getCommands: () => skills.map(([name, path]) => ({ name: `skill:${name}`, source: "skill", sourceInfo: { path } })) });
const role = (tools, skills = [], ofUser = false) => ({ tools, skills, ofUser });

test("a role file that does not read, says too little or names no level takes its name away", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-roles-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.mkdirSync(path.join(dir, "agents"));
  const files = { worker: "---\ntools: read\ndescription: Reads only: no edits\n---\n", scout: "---\ntools: read\n---\n", reviewer: "---\ndescription: d\nthinking: huge\n---\n", mine: "---\nname: general-purpose\ndescription: Reads only: no edits\n---\n", odd: "---\ndescription: Shows a file: this one\n---\nname: judge\n" };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, "agents", `${name}.md`), text);
  fs.mkdirSync(path.join(dir, "agents", "planner.md"));
  const { roles, refused, problems } = loadRoles(dir, dir, false);
  for (const [name, why] of [["worker", /worker\.md does not read: /], ["scout", /needs a description/], ["reviewer", /"huge" is not a level/], ["planner", /planner\.md does not read: EISDIR/], ["general-purpose", /mine\.md does not read: /]]) {
    assert.ok(!roles.has(name), name);
    assert.match(refused.get(name), why);
  }
  assert.equal(problems.length, 6);
  assert.ok(roles.has("judge"), "a line in the text of a file names no role");
  assert.match(loadRoles("/dev/null", dir, false).problems[0], /^\/dev\/null\/agents does not read: ENOTDIR/);
});

test("tools bring the extension that provides them; unknown ones are named", () => {
  const plan = planTools(role(["read", "web", "gone", "wait_for"], ["s", "t"]), host({ read: "/override.ts", web: "/web.ts" }, [["s", "/s/SKILL.md"]]));
  assert.deepEqual([plan.tools, plan.extensions, plan.missing, plan.skills], [["read", "web", "wait_for"], ["/override.ts", "/web.ts"], ["gone", "skill t"], ["/s/SKILL.md"]]);
  const skills = (ofUser) => planTools(role(undefined, ["/x/SKILL.md"], ofUser), host({}));
  assert.deepEqual([skills(true).skills, skills(false).skills, skills(false).missing], [["/x/SKILL.md"], [], ["skill /x/SKILL.md"]], "only the user's own role names a skill by its path");
});

test("an MCP tool brings the adapter, and the child is told to register that tool alone", () => {
  const plan = planTools(role(["mcp:my-srv/Look", "mcp:other"]), host({ mcp: "/adapter.ts" }));
  assert.deepEqual(plan.extensions, ["/adapter.ts"]);
  assert.equal(plan.env.MCP_DIRECT_TOOLS, "my-srv/Look,other");
  assert.deepEqual(plan.tools, ["my-srv_Look", "my_srv_Look", "mcp__my_srv__Look", "other_*", "other_*", "mcp__other__*"]);
  assert.deepEqual(planTools(role(["mcp:my-srv"]), host({})).missing, ["mcp:my-srv"]);
});

const said = (text, stopReason, more = {}) => ({ role: "assistant", content: [{ type: "text", text }], stopReason, ...more });

test("only a last message that stopped by itself and holds text is a success", () => {
  assert.deepEqual(judge(said(" ok ", "stop"), ""), { state: "done", text: "ok" });
  assert.deepEqual(judge(said("", "stop"), "before"), { state: "failed", text: "before", error: "its last message was empty" });
  assert.equal(judge(said("part", "length"), "").state, "failed");
  assert.equal(judge(said("", "error", { errorMessage: "boom" }), "x").error, "boom");
  assert.equal(judge(undefined, "").state, "failed");
});

test("only the records a pass uses are parsed", () => {
  const yes = ['{"type":"agent_settled","aborted":false}', '{"id":"d1","type":"response","command":"prompt"', '{"type":"message_end","message":{"role":"assistant"', '{"type":"message_start","message":{"role":"user"', '{"type":"turn_start"}'];
  const no = ['{"type":"message_update","usage"', '{"type":"message_end","message":{"role":"toolResult"', '{"type":"tool_execution_end"', '{"type":"agent_end"', "noise"];
  assert.deepEqual(yes.filter((l) => !wantsLine(l)), []);
  assert.deepEqual(no.filter(wantsLine), []);
});

test("long answers keep head and tail, and notices share the free context", () => {
  const short = shorten("a".repeat(700) + "b".repeat(700), 1000, "see file");
  assert.match(short, /^a{700}\n\[\.\.\. 400 characters left out; see file \.\.\.\]\nb{300}$/);
  assert.equal(shareOf(1, undefined), 10_000);
  assert.equal(shareOf(4, { tokens: 180_000, contextWindow: 200_000 }), 5_000);
  assert.equal(shareOf(3, { tokens: 200_000, contextWindow: 200_000 }), 1_000);
});
