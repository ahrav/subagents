// Launch cost with the scripted provider: time from the Agent call to each child's first model request, time a child adds
// beyond its own work, how long the parent's event loop stands still, and memory. Costs no money.
import * as fs from "node:fs";
import { Session, agent, script, sleep, until } from "../tests/support/session.mjs";

const RUNS = Number(process.env.RUNS ?? 5);
/** How long a child works. All of them have to be alive at once, so a machine under load needs more. */
const WORK_MS = Number(process.env.WORK_MS ?? 700);
const LAG = `import * as fs from "node:fs"; export default (pi) => { if (process.env.PI_SUBAGENTS_DEPTH) return; let last = performance.now(), worst = 0; setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 5); last = now; }, 5).unref(); pi.on("agent_start", () => { worst = 0; }); pi.on("agent_settled", () => fs.writeFileSync(process.env.SCRIPT_LOG + ".lag", String(worst))); };`;
const median = (xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)];
const rss = (pid) => Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024;

console.log("children | first request ms | last request ms | overhead ms | parent stall ms | child MB");
for (const n of [1, 8, 16]) {
  const rows = [];
  for (let i = 0; i < RUNS; i++) {
    const s = Session.start({ extensions: { "lag.ts": LAG } });
    const one = agent(script({ text: "k", delayMs: WORK_MS }), { run_in_background: false }).tools[0];
    await s.prompt({ tools: Array.from({ length: n }, () => one) }, { text: "ok" });
    await until(() => s.requests(1).length === n, "every child");
    await sleep(100);
    const memory = median(s.requests(1).map((r) => rss(r.pid)));
    await s.settled(1);
    const failed = s.results("Agent").filter((r) => !r.text.includes('state="done"'));
    if (failed.length || s.results("Agent").length !== n) throw new Error(`${s.results("Agent").length} of ${n} children came back, ${failed.length} without an answer: ${failed[0]?.text ?? ""}`);
    const [start, end] = s.requests(0).map((r) => r.at);
    const firsts = s.requests(1).map((r) => r.at - start);
    rows.push([Math.min(...firsts), Math.max(...firsts), end - start - WORK_MS, Number(fs.readFileSync(`${s.log}.lag`, "utf8")), memory]);
    await s.stop();
  }
  console.log([n, ...rows[0].map((_, c) => Math.round(median(rows.map((r) => r[c]))))].join(" | "));
}
