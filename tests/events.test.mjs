import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Session, agent, call, script, sleep, until } from "./support/session.mjs";

const PARTNER = (dir) => `import * as fs from "node:fs";
export default (pi) => {
  if (process.env.PI_SUBAGENTS_DEPTH) return;
  pi.events.on("subagents:roles", (dirs) => dirs.push(${JSON.stringify(dir)}));
  pi.events.on("subagents:ended", (ended) => fs.appendFileSync(process.env.SCRIPT_LOG + ".ended", JSON.stringify(ended) + "\\n"));
  const mark = (name) => fs.writeFileSync(process.env.SCRIPT_LOG + name, String(Date.now()));
  pi.on("session_shutdown", (event) => event.reason === "reload" && (mark(".gone"), new Promise((resolve) => setTimeout(resolve, 2500))));
  pi.on("session_start", (event) => void (event.reason === "reload" && mark(".back")));
  pi.registerCommand("again", { description: "reload", handler: async (_args, ctx) => { await ctx.reload(); } });
};`;

test("another extension brings a role and hears of every end, also of one during a reload", { timeout: 60_000 }, async () => {
  const roles = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "subagents-roles-"));
  fs.writeFileSync(path.join(roles, "lane.md"), "---\nname: lane\ndescription: one lane\ntools: bash\nthinking: high\n---\nDo it.");
  const s = Session.start({ extensions: { "partner.ts": PARTNER(roles) } });
  const ended = () => (fs.existsSync(`${s.log}.ended`) ? fs.readFileSync(`${s.log}.ended`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  try {
    await s.prompt(agent(script({ text: "one" }), { subagent_type: "lane", name: "first" }), { text: "ok" });
    await until(() => s.notices().length === 1, "the first result");
    await s.settled(2);
    const [one] = ended();
    assert.deepEqual([one.name, one.role, one.state, one.model, one.effort, one.pass, one.turns, one.cost], ["first", "lane", "done", "scripted/claude-one", "high", 1, 1, 0.01]);
    assert.ok(one.durationMs > 0 && fs.existsSync(one.sessionFile));

    await s.prompt(agent(script(call("bash", { command: `until [ -e ${s.log}.gone ]; do sleep 0.1; done` }), { text: "two" }), { subagent_type: "lane", name: "second" }), { text: "ok" });
    await until(() => s.requests(1).length === 2, "the second child's request");
    await s.settled(3);
    await s.rpc({ type: "prompt", message: "/again" });
    await until(() => ended().length === 2, "the second end");
    assert.deepEqual([ended()[1].name, ended()[1].state], ["second", "done"]);
    await until(() => s.notices().length === 2, "the second result");
    await sleep(200);
    const file = (await s.rpc({ type: "get_state" })).data.sessionFile;
    const entries = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(entries.filter((e) => e.type === "usage").length, 2);
    const { state, endedAt } = entries.findLast((e) => e.customType === "subagents").data;
    const [gone, back] = [".gone", ".back"].map((name) => Number(fs.readFileSync(s.log + name, "utf8")));
    assert.equal(state, "done");
    assert.ok(gone < endedAt && endedAt < back, `the end at ${endedAt} falls into the reload from ${gone} to ${back}`);
  } finally {
    await s.stop();
    fs.rmSync(roles, { recursive: true, force: true });
  }
});
