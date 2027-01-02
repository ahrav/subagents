import assert from "node:assert/strict";
import { test } from "node:test";
import { baseName, chooseEffort, familyOf, findModel, firstModel, ladderOrder, makerOf, namesOf, orderApart, parseModelRequest, stepDown } from "../src/models.ts";

const model = (provider, id, thinkingLevelMap) => ({ provider, id, reasoning: true, ...(thinkingLevelMap ? { thinkingLevelMap } : {}) });
const opus = model("amazon-bedrock", "global.anthropic.claude-opus-5-6", { xhigh: "xhigh", max: "max" });
const opusUs = model("amazon-bedrock", "us.anthropic.claude-opus-5-6");
const opusOld = model("amazon-bedrock", "global.anthropic.claude-opus-5-5");
const opusRouter = model("openrouter", "anthropic/claude-opus-5.6");
const astra = model("amazon-bedrock", "global.openai.gpt-6.2-astra", { xhigh: "xhigh" });
const glm = model("amazon-bedrock", "global.zai.glm-5.3");
const all = [opusUs, opusOld, opusRouter, opus, astra, glm];

test("base names and families ignore the route", () => {
  assert.equal(baseName(opus.id), "claude-opus-5-6");
  assert.equal(baseName(astra.id), "gpt-6.2-astra");
  assert.equal(baseName(opusRouter.id), "claude-opus-5.6");
  assert.deepEqual([opus, astra, glm, model("x", "strange-1")].map(familyOf), ["anthropic", "openai", "zai", "strange-1"]);
});

test("a model has one maker under each host that serves it", () => {
  const of = (...ids) => ids.map((id) => makerOf({ id }));
  assert.deepEqual(of("accounts/fireworks/models/minimax-m3", "accounts/fireworks/routers/minimax-latest", "MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMaxAI/MiniMax-M3", "minimax/minimax-m3"), Array(6).fill("minimax"));
  assert.deepEqual(of("accounts/fireworks/models/nemotron-3-ultra-nvfp4", "nvidia/nemotron-3-ultra", "nvidia/Llama-3.1-Nemotron-70B-Instruct-HF", "nvidia/Llama3-ChatQA-1.5-70B"), Array(4).fill("nvidia"));
  assert.deepEqual(of("~openai/gpt-astra-latest", "openai/gpt-6.2-astra", "~anthropic/claude-opus-latest"), ["openai", "openai", "anthropic"]);
  assert.deepEqual(of("accounts/fireworks/models/strange-1", "accounts/fireworks/models/other-1", "ministral-8b-latest"), ["strange-1", "other-1", "mistral"]);
  for (const { id } of all) assert.equal(makerOf({ id }), familyOf({ id }));
  // A maker that tuned another one's model has two names, and each counts for what it is.
  const tuned = { provider: "a", id: "nvidia/Mistral-NeMo-Minitron-8B-Instruct" };
  assert.deepEqual(namesOf(tuned), ["mistral", "maker nvidia"]);
  assert.equal(firstModel([tuned, { provider: "a", id: "ministral-8b-latest" }], ["Mistral-NeMo", "ministral-8b"], "a", new Set(namesOf(tuned)))?.model.id, "ministral-8b-latest");
});

test("a level suffix is split off, and any other colon stays", () => {
  assert.deepEqual(parseModelRequest("a/b:high"), { text: "a/b", effort: "high" });
  assert.deepEqual(parseModelRequest("a/b:free"), { text: "a/b:free" });
});

test("a model is found by full name, id, base name or part, on the caller's provider and the global route first", () => {
  assert.equal(findModel(all, "amazon-bedrock/us.anthropic.claude-opus-5-6"), opusUs);
  assert.equal(findModel(all, "claude-opus-5-6", "amazon-bedrock"), opus);
  assert.equal(findModel(all, "claude-opus-5.6", "openrouter"), opusRouter);
  assert.equal(findModel(all, "opus 5.6", "amazon-bedrock"), opus);
  assert.equal(findModel(all, "astra"), astra);
  const routes = ["openai/gpt-6", "azure/gpt-6"].map((id) => model("openrouter", id));
  assert.equal(findModel(routes, "openrouter/azure/gpt-6"), routes[1]);
  assert.equal(findModel(routes, "openrouter/gpt-6"), routes[0]);
  assert.throws(() => findModel([routes[0]], "openrouter/azure/gpt-6"), /unavailable here/);
  const spelled = ["claude-opus-5-6", "claude-opus-5.6"].map((id) => model("anthropic", id));
  assert.equal(findModel(spelled, "anthropic/claude-opus-5.6"), spelled[1]);
});

test("a name that fits several models, or none, is an error that lists names", () => {
  assert.throws(() => findModel(all, "opus"), /fits several: .*claude-opus-5-6/);
  assert.throws(() => findModel(all, "gemini"), /unavailable here\. Available: .*glm-5\.3/);
  assert.throws(() => findModel(all, ""), /unavailable/);
  // So does a route in the id.
  for (const text of ["amazon-bedrock/us.anthropic.claude-opus-5-6", "us.anthropic.claude-opus-5-6"]) assert.throws(() => findModel([opus], text, "amazon-bedrock"), /unavailable here/, text);
  assert.equal(findModel([opusUs, opus], "Amazon-Bedrock/US.anthropic.claude-opus-5-6"), opusUs);
  // A named provider holds, also where another one has the same model.
  assert.equal(findModel(all, "openrouter/claude-opus-5-6", "amazon-bedrock"), opusRouter);
  assert.equal(findModel([opus, opusRouter], "Amazon-Bedrock/opus 5.6", "openrouter"), opus);
  assert.equal(findModel(all, "openrouter/anthropic/claude-opus-5.6", "amazon-bedrock"), opusRouter);
  const direct = model("anthropic", "claude-opus-5.6");
  assert.equal(findModel([opusRouter, direct], "anthropic/claude-opus-5.6", "openrouter"), direct);
  for (const text of ["amazon-bedrock/claude-opus-5-6", "amazon-bedrock/opus", "anthropic/claude-opus-5.6"]) assert.throws(() => findModel([opusRouter], text, "openrouter"), /unavailable here\. Available: openrouter\//, text);
});

test("the first usable model outside the avoided families is taken", () => {
  assert.equal(firstModel(all, ["gemini", "claude-opus-5-6", "astra"], "amazon-bedrock")?.model, opus);
  assert.equal(firstModel(all, ["claude-opus-5-6", "astra:max"], undefined, new Set(["anthropic"]))?.model, astra);
  assert.equal(firstModel(all, ["claude-opus-5-6"], undefined, new Set(["anthropic"])), undefined);
});

test("a text that names no provider keeps to the session's where the user has no list", () => {
  assert.equal(findModel(all, "claude-opus-5-6", "openrouter", true), opusRouter);
  assert.equal(findModel(all, "amazon-bedrock/claude-opus-5-6", "openrouter", true), opus);
  assert.throws(() => findModel(all, "astra", "openrouter", true), /unavailable here\. Available: [^]*amazon-bedrock\/global\.openai\.gpt-6\.2-astra/);
  assert.equal(firstModel(all, ["astra", "claude-opus-5-6"], "openrouter", undefined, true)?.model, opusRouter);
});

test("a level the model lacks is lowered and named", () => {
  assert.deepEqual(chooseEffort(opus, "max"), { level: "max" });
  assert.deepEqual(chooseEffort(astra, "max"), { level: "xhigh", asked: "max" });
});

test("stepping down goes one level at a time and stops at high", () => {
  assert.equal(stepDown(opus, "max"), "xhigh");
  assert.equal(stepDown(opus, "xhigh"), "high");
  assert.equal(stepDown(opus, "high"), undefined);
  assert.equal(stepDown(opus, "medium"), undefined);
});

test("the order of a check leaves out the families that it is to stay outside of, and one that is not known names no model", () => {
  const order = "amazon-bedrock/global.anthropic.claude-fable-5-2 amazon-bedrock/global.openai.gpt-6.2-astra amazon-bedrock/global.zai.glm-5.3";
  assert.equal(orderApart(order, ["anthropic"]), "amazon-bedrock/global.openai.gpt-6.2-astra amazon-bedrock/global.zai.glm-5.3");
  assert.equal(orderApart(undefined, ["anthropic"]), "");
  assert.equal(orderApart("amazon-bedrock/global.anthropic.claude-fable-5-2", ["anthropic"]), "");
});

test("the list of model-ladder.json becomes an order under the first provider that has each model", () => {
  const has = (provider, id) => (id === "a" ? true : id === "b" && provider === "amazon-bedrock-runtime");
  assert.equal(ladderOrder(["a", "b", "c"], has), "amazon-bedrock/a amazon-bedrock-runtime/b");
  for (const ids of [undefined, {}, [], ["a", 1], ["a b"], ["a,b"], [""]]) assert.equal(ladderOrder(ids, has), undefined, JSON.stringify(ids));
});
