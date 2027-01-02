import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { endOf } from "../src/stops.ts";
import { agent, call, once, run, script } from "./support/session.mjs";

/** Ordinary faults, each as an adapter of pi hands it on. `tries` is how often a child sends one request that ends so. `asks` marks an end whose cause nobody can tell. */
const faults = fs.readFileSync(new URL("support/faults.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const now = { run_in_background: false };

test("each ordinary fault holds nothing back, and pi sends its request as often as the table says", () => {
  for (const { name, tries, asks, end } of faults) {
    const message = { stopReason: "error", ...end };
    assert.equal(endOf(message)?.kind, asks ? "unknown" : undefined, name);
    assert.equal(isRetryableAssistantError(message) && !isContextOverflow(message) ? 4 : 1, tries, name);
  }
});

/** The first fault of each class. A class has one number of tries, one typed stop reason and one set of fields, which pass from the child to its parent. */
const shown = [...Map.groupBy(faults, ({ tries, asks, end }) => [tries, asks, end.rawStopReason, ...Object.keys(end).sort()].join()).values()].map(([first]) => first);

await run("behind an ordinary fault a child tries again as pi does, and the same brief goes out again", { config: { maxConcurrent: 4 } }, async (s) => {
  const briefs = shown.map(({ end: { errorMessage = "", ...fields } }, i) => `fault-${i}.\n${script({ error: errorMessage, fields })}`);
  const launch = (round) => ({ tools: briefs.flatMap((brief, i) => agent(brief, { name: `${round}-${i}`, model: "claude-one", ...now }).tools) });
  await s.prompt(launch("first"), launch("second"), { text: "ok" });
  await s.settled(1, 80_000);
  const tries = shown.map((_fault, i) => {
    const by = Map.groupBy(s.requests(1).filter(({ last }) => last.startsWith(`fault-${i}.`)), ({ pid }) => pid);
    return [...by.values()].map((sent) => sent.length);
  });
  assert.deepEqual(Object.fromEntries(shown.map(({ name }, i) => [name, tries[i]])), Object.fromEntries(shown.map(({ name, tries: n, asks }) => [name, asks ? [n] : [n, n]])));
  const asked = shown.filter(({ asks }) => asks).length;
  s.fails(asked, /^Nothing went out: [^]*`fault: content filter`/);
  s.lost = shown.flatMap(({ asks }, i) => [`first-${i} 1`, ...(asks ? [] : [`second-${i} 1`])]);
});

/** A throttle, an outage and a lost connection. */
const PASSING = ["429 without a body in a model-stream error", "an outage", "a name that does not resolve now"];
for (const args of [["-p"], ["--mode", "json"]])
  await run(`a run with ${args.join(" ")} tries again behind a throttle, an outage and a lost connection`, {}, async (s) => {
    // `times` counts all requests of the process, so each step fails once and its second try is answered.
    const steps = PASSING.map((name, i) => ({ error: faults.find((fault) => fault.name === name).end.errorMessage, times: 2 * i + 1, ...call("bash", { command: "true" }) }));
    const { status, text, said } = await once(s, args, ...steps, { text: "answered" });
    assert.deepEqual([status, s.requests(0).length], [0, 2 * PASSING.length + 1], said);
    assert.match(text, /answered/);
  });
