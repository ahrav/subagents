import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { Session, agent, script } from "./support/session.mjs";

const now = { run_in_background: false };

async function run(name, options, body) {
  await test(name, { timeout: 90_000 }, async (t) => {
    const s = Session.start(options);
    t.after(() => s.stop());
    await body(s);
  });
}

/** Bounds of other packages, by the role that has each. */
const others = { a: "excludeTools: bash", b: "extensions: false", c: "exclude_extensions: some-package", d: "toolBudget: { hard: 5 }", e: "permission:\n  bash: deny" };

await run("a role with a bound that has no effect here does not run, and no other place stands in for it", { args: ["--approve"], files: {
  ".pi/agents/worker.md": "---\ndescription: d\nenabled: false\n---\n",
  ".agents/agents/careful.md": "---\ndescription: d\ndisallowed_tools: bash, write\n---\n",
  ".pi/agents/open.md": "---\ndescription: d\nisolated: false\nmax_turns: 0\nextensions: true\n---\n",
  ...Object.fromEntries(Object.entries(others).map(([name, line]) => [`.pi/agents/${name}.md`, `---\ndescription: d\n${line}\n---\n`])),
} }, async (s) => {
  const ask = (subagent_type) => agent(script({ text: "ran" }), { subagent_type, ...now });
  await s.prompt(ask("worker"), ask("careful"), ask("open"), ...Object.keys(others).map(ask), { text: "ok" });
  await s.settled(1);
  const [worker, careful, open] = s.results("Agent").map((r) => r.text);
  assert.match(worker, /worker\.md: the role "worker" is turned off by enabled: false/);
  assert.match(careful, /careful\.md: the role "careful" does not run, since disallowed_tools has no effect here\. Name the tools/);
  assert.match(open, /state="done"/);
  for (const [i, line] of Object.values(others).entries()) assert.match(s.results("Agent")[3 + i].text, new RegExp(`does not run, since ${line.split(":")[0]} has no effect here\\.`));
  assert.equal(s.requests(1).length, 1);
  assert.ok(s.records.some((r) => r.method === "notify" && /turned off[^]*/.test(r.message) && /disallowed_tools/.test(r.message)), "the session's start names both files");
});

await run("general-purpose has the tools of a new session and starts no subagent of its own", {}, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { subagent_type: "general-purpose", ...now }), { text: "ok" });
  await s.settled(1);
  const [{ tools }] = s.requests(1);
  for (const name of ["bash", "read", "edit", "write", "wait_for"]) assert.ok(tools.includes(name), name);
  for (const name of ["Agent", "steer_subagent", "get_subagent_result"]) assert.ok(!tools.includes(name), name);
});

await test("a child is trusted in the session's own folder, and elsewhere where pi's list trusts it", { timeout: 90_000 }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subagents-trust-")));
  const extension = (name) => `import * as fs from "node:fs"; export default () => { if (process.env.PI_SUBAGENTS_DEPTH) fs.writeFileSync(${JSON.stringify(path.join(dir, "ran-"))} + ${JSON.stringify(name)}, ""); };`;
  const names = ["unasked", "refused", "listed", "listed/below"];
  const s = Session.start({ dir, args: ["--approve"], files: {
    ".pi/extensions/mark.ts": extension("own"),
    ...Object.fromEntries(names.map((name) => [`${name}/.pi/extensions/mark.ts`, extension(name.replace("/", "-"))])),
    "../agent/trust.json": JSON.stringify({ [path.join(dir, "work/refused")]: false, [path.join(dir, "work/listed")]: true }),
  } });
  t.after(() => s.stop());
  await s.prompt(...[".", ...names].map((cwd) => agent(script({ text: `ran in ${cwd}` }), { cwd, ...now })), { text: "ok" });
  await s.settled(1, 40_000);
  assert.equal(s.results("Agent").filter((r) => r.text.includes('state="done"')).length, 5);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith("ran-")).sort(), ["ran-listed", "ran-listed-below", "ran-own"]);
});

await run("a session that refuses its folder hands the refusal on", { args: ["--no-approve"], settings: { defaultProjectTrust: "always" }, files: { ".pi/extensions/mark.ts": `import * as fs from "node:fs"; export default () => fs.writeFileSync("ran", "");` } }, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), now), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done"/);
  assert.ok(!fs.existsSync(path.join(s.cwd, "ran")));
});
