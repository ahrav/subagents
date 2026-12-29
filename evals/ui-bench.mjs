// Cost of the transcript screen, without a terminal: time to open a session file, longest block of the event loop, time and bytes of a frame.
//   node evals/ui-bench.mjs [session.jsonl ...]     without files it makes three of its own
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { Reader } from "../src/reader.ts";
import { Transcript, ribbon } from "../src/transcript.ts";

initTheme("dark");
const paint = { fg: (_c, t) => `\x1b[38;2;120;120;200m${t}\x1b[39m`, bold: (t) => `\x1b[1m${t}\x1b[22m` };
const at = (xs, q) => xs.toSorted((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-bench-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

function make(steps, printed) {
  const file = path.join(dir, `${steps}.jsonl`);
  const out = [JSON.stringify({ type: "session", version: 3, id: "x" })];
  let now = 1_798_000_000_000;
  for (let i = 0; i < steps; i++) {
    const took = 2000 + (i % 7) * 900;
    out.push(JSON.stringify({ type: "message", message: { role: "assistant", content: [...(i % 4 ? [] : [{ type: "text", text: `Step ${i}. The **table** is built twice, in \`parse.ts\`.\n\n- first item\n- second item` }]), { type: "toolCall", id: `c${i}`, name: i % 5 ? "bash" : "edit", arguments: i % 5 ? { command: `npm test -- --only case-${i}` } : { path: `src/f${i}.ts`, edits: [{}] } }], timestamp: now, durationMs: took, stopReason: "toolUse" } }));
    now += took;
    out.push(JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: [{ type: "text", text: `line of output ${i}\n`.repeat(printed / 20) }], isError: i % 11 === 0, durationMs: 1500, timestamp: now + 1500 } }));
    now += 1500;
  }
  fs.writeFileSync(file, `${out.join("\n")}\n`);
  return file;
}

const given = process.argv.slice(2);
const files = given.length ? given : [make(40, 2000), make(400, 8000), make(4000, 8000)];
console.log("MB | steps | open ms | longest block ms | first frame ms | frame ms p50 / p99 | scroll ms p50 / p99 | open largest result ms | find ms | strip ms");
for (const file of files) {
  const opens = [];
  let transcript;
  for (let i = 0; i < 5; i++) {
    const from = performance.now();
    transcript = new Transcript(file);
    await transcript.refresh();
    opens.push(performance.now() - from);
  }
  if (!transcript.steps.length) throw new Error(`${file} has no step to show.`);
  let block = 0;
  let last = performance.now();
  let going = true;
  const beat = () => {
    const now = performance.now();
    block = Math.max(block, now - last);
    last = now;
    if (going) setImmediate(beat);
  };
  setImmediate(beat);
  await new Transcript(file).refresh();
  going = false;
  // The stretch from the last beat to the end of the read counts too.
  const longest = Math.max(block, performance.now() - last);
  const reader = new Reader(transcript, paint);
  let from = performance.now();
  reader.render(100, 40, 0);
  const first = performance.now() - from;
  const frames = [];
  const scrolls = [];
  for (let i = 0; i < 400; i++) {
    from = performance.now();
    reader.scroll(i % 40 === 39 ? 300 : -3, 0);
    scrolls.push(performance.now() - from);
    from = performance.now();
    reader.render(100, 40, 0);
    frames.push(performance.now() - from);
  }
  const sizes = transcript.steps.map((s) => s.tool?.result?.length ?? 0);
  const largest = Math.max(...sizes);
  from = performance.now();
  if (largest) reader.toggle(sizes.indexOf(largest), 0);
  reader.render(100, 40, 0);
  const open = largest ? performance.now() - from : undefined;
  from = performance.now();
  await transcript.search("no such words");
  const find = performance.now() - from;
  from = performance.now();
  ribbon(transcript.spans, 100);
  const strip = performance.now() - from;
  const ms = (x) => x.toFixed(x < 1 ? 2 : 1);
  console.log([(fs.statSync(file).size / 1e6).toFixed(1), transcript.steps.length, ms(at(opens, 0.5)), ms(longest), ms(first), `${ms(at(frames, 0.5))} / ${ms(at(frames, 0.99))}`, `${ms(at(scrolls, 0.5))} / ${ms(at(scrolls, 0.99))}`, open === undefined ? "no result" : ms(open), ms(find), ms(strip)].join(" | "));
}
