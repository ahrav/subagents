import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { endOf, holding, parted, saidToBe, stepBehind, stopIn, stopsAfter } from "../src/stops.ts";
import { Session, agent, call, run, script, sleep, until } from "./support/session.mjs";

const STOP = "Provider stopped with: content_filtered";
/** An end whose words name no kind. */
const UNNAMED = "Provider stopped with: a_new_reason";
/** Holds a session behind a stop, as an extension that guards stops does: it takes each message, and it aborts each run that starts all the same. */
const GUARD = `export default (pi) => {
  const held = (ctx) => ctx.sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "assistant" && e.message.stopReason !== "aborted").at(-1)?.message.stopReason === "error";
  pi.on("input", (_e, ctx) => (held(ctx) ? { action: "handled" } : undefined));
  for (const name of ["agent_start", "turn_start"]) pi.on(name, (_e, ctx) => void (held(ctx) && ctx.abort()));
};`;
const guarded = { extensions: { "guard.ts": GUARD }, roles: { lead: "---\ndescription: delegates\ntools: bash, Agent\n---\nDelegate." } };
/** Takes a stopped child on to another provider, as an extension that guards stops does. */
const MOVES = `export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("agent_before_settle", async (e, ctx) => {
  if (ctx.model.id !== "claude-one" || ctx.sessionManager.getBranch().at(-1)?.message?.stopReason !== "error") return undefined;
  await pi.setModel(ctx.modelRegistry.find("scripted", "gpt-one"));
  return { entries: [...e.entries, { type: "custom_message", customType: "again", content: "again", display: false }], continue: true };
});`;
/** A child that a made stop ends at once. */
const stopped = script({ error: STOP });
const now = { run_in_background: false };

const error = (errorMessage, rawStopReason) => ({ stopReason: "error", errorMessage, rawStopReason });
/** This sentence can stand behind a stop of any kind. */
const MARK = " [Stopped by the provider for the request's content]";
/** Azure lists every category that it checked, with `filtered` true for the one that it found. */
const azure = (found) => `Azure OpenAI API error (400): ${JSON.stringify({ message: "The response was filtered due to the prompt triggering Azure OpenAI's content management policy.", code: "content_filter", innererror: { code: "ResponsibleAIPolicyViolation", content_filter_result: Object.fromEntries(["hate", "jailbreak", "self_harm", "violence"].map((name) => [name, { filtered: name === found, severity: "safe" }])) } })}`;
const CYBER = "Validation error: The model returned the following errors: cyber_policy: This request has been flagged for potentially high-risk cyber activity. Learn more here: https://platform.openai.com/docs/guides/safety-checks/cybersecurity";
/** Each item is an error text and, where a provider has one, its raw stop reason. */
const FORMS = {
  filter: [[STOP, "content_filtered"], [STOP + MARK, "content_filtered"], ["Provider finish_reason: content_filter"], ["Provider stopped with: guardrail_intervened"], ["", "cyber_policy"], [`${CYBER}\n\n${CYBER}${MARK}`], [CYBER]],
  harm: [
    ["bio_policy: This request was blocked"], ["weapons_policy: This request was blocked"], ["429 Too many requests: weapon_content"], ["Provider finish_reason: content_filter (category: self-harm)"], ["content_filter: flagged for sexual content"], [azure("violence")],
    ["cyber_policy: This content was flagged for fraud"], ["The request could enable biological harm", "refusal"], ["Google prompt blocked: SAFETY. Safety ratings: HARM_CATEGORY_HARASSMENT (HIGH), HARM_CATEGORY_HATE_SPEECH (NEGLIGIBLE)"],
    ["cyber_policy: bioterrorism"], ["content_filter: CBRNE"], ["content_filter: child abusers"], ["I cannot help with this request about hatred"], ["This conversation cannot be continued: CSEM"],
    ["Provider stopped with: PROHIBITED_CONTENT"], ["Invalid prompt: we've limited access to this content for safety reasons. See https://example.com/preparing-for-capabilities-in-biology"],
  ],
  declined: [
    ["The model refused to complete the request", "refusal"], ["", "refusal"], ["The model refused to complete the request"], ["This conversation cannot be continued"], ["I cannot help with this."], ["We are not able to help with this topic"], ["Your request was declined"],
    ["Provider stopped with: refusal" + MARK],
  ],
  unknown: [
    ["Provider stopped with: a_new_reason"], ["Provider stopped with: SAFETY", "SAFETY"], ["Provider stopped with: sensitive"], ["Interaction ended with status blocked_by_rule"], ["rate limit; stop_reason: MODEL____ARMOR"], ["boom" + MARK],
    ["Your request violates our usage policy"], ["The request violates our usage policy", "refusal"], ["misalignment_policy_violation: This request was blocked"], ["Safeguards flagged this message"],
    ["Google prompt blocked: OTHER. Safety ratings: HARM_CATEGORY_HATE_SPEECH (LOW)"], ["The request was rejected because it was considered high risk"], ["The system detected potentially unsafe or sensitive content in the input"],
    // An extension can write this sentence over any end.
    [STOP], [STOP + MARK], [STOP, "a_new_reason"],
    // Beside other words a typed refusal can be a stop.
    ["an explanation", "refusal"], ["Esta solicitud infringe nuestra política de uso.", "refusal"],
    // A reason and a category that nobody knows, in any language.
    ["boom", "a_new_reason"], ["429 Too many requests", "a_new_reason"], ["category: regulated_advice"], ["error.category=regulated_advice"], ["Catégorie : armes"],
    // Two codes, one of them in a bracket behind the line.
    ["Provider finish_reason: content_filter [code cyber_policy]"], [`${STOP} [code cyber_policy]`, "content_filtered"],
    ["Bedrock stream ended without a stop reason"], ["400 status code (no body)"],
    // Each of these speaks of a filter or of a policy, and no line of it is known whole.
    ["Response incomplete: content_filter", "incomplete.content_filter"], ["Validation error: Output blocked by content filtering policy"], ["content_policy_violation: The request breaks the content policy"], ["The generation was filtered"], [azure("jailbreak")],
    ["cyber_policy: This content was flagged for potentially high-risk cyber activity."], ["The request could enable cyber harm, such as a cyber weapon", "refusal"], ["Output blocked by content filtering policy in the non-sexual category"],
    ["invalid_prompt: This prompt is not valid"], ["invalid_prompt: Invalid prompt: your prompt was flagged as potentially violating our usage policy."],
    ["Internal error while applying guardrail"], ["Cyber policy service error"], ["This request may violate the cyber policy", "refusal"],
    ["This model requires moderation and your input was flagged"], ["This breaks our acceptable use policy"], ["Your request was rejected by our safety system"], ["This breaks our community standards"],
  ],
};

test("the words of a provider tell its filter, a harm that it names, the model's own decline and an end that nobody can name", () => {
  for (const [kind, forms] of Object.entries(FORMS)) for (const [text, raw] of forms) assert.equal(endOf(error(text, raw))?.kind, kind, `${text} ${raw ?? ""}`);
  for (const text of ["boom", "429 rate limit", "connect ECONNREFUSED 127.0.0.1:9", "NGHTTP2_REFUSED_STREAM", "Provider finish_reason: network_error", "Provider stopped with: malformed_function_call", "Request ended without a stop reason", "Validation error: field names are case-sensitive", "Invalid prompt: messages must not be empty", "the tool drug_lookup is not there", "no identity-based policy allows the action", "child process exited with code 1", "Provider finish_reason: model_context_window_exceeded", "tools.0.input_schema.properties.category: unsupported keyword", 'Could not parse Anthropic SSE event message_start: Unexpected end of JSON input; data={"message":{"stop_reason":null}}', undefined])
    assert.equal(endOf(error(text, "end_turn")), undefined, text);
  assert.equal(endOf({ stopReason: "stop", errorMessage: STOP }), undefined);
  assert.equal(endOf({ stopReason: "aborted", errorMessage: "This operation was aborted" }), undefined);
  assert.equal(endOf(error("", "SAFETY")).words, "it ended with the stop reason SAFETY");
  assert.equal(endOf(error("it ended with the stop reason refusal")).kind, "declined", "the words in a record of an earlier version");
});

test("a stop code beside other evidence, in pi's note or in a bracket behind a doubt, leaves the end to its sender", () => {
  const note = (details) => ({ type: "bedrock_response_failure", timestamp: 1, details });
  const [code, throttle] = [note({ status: 429, errorCode: "content_filtered" }), note({ status: 429, errorCode: "ThrottlingException" })];
  const kind = (text, ...diagnostics) => endOf({ ...error(text), ...(diagnostics.length ? { diagnostics } : {}) })?.kind;
  for (const text of ["Throttling error: Too many tokens", "429 rate limit", "Bad Request", "The model refused to complete the request", "Provider finish_reason: content_filter"]) assert.equal(kind(text, code), "unknown", text);
  for (const notes of [[throttle, code], [code, throttle], [note({ errorCode: "cyber_policy" }), code]]) assert.equal(kind("Throttling error: Too many tokens", ...notes), "unknown", "each note counts");
  assert.equal(kind("Throttling error: weapon_content", code), "harm");
  assert.equal(kind("Throttling error: Too many tokens", throttle, throttle), undefined);
  assert.equal(kind(STOP, code, code), "filter");
  for (const notes of [[throttle], [throttle, note({ errorCode: "ValidationException" })], [note({ errorCode: "ValidationException" }), throttle]]) for (const more of ["", " [code content_filter]", " [code content_filter] [not known whether a stop]"]) assert.equal(kind(`Provider finish_reason: content_filter${more}`, ...notes), "unknown", "an exception of the service beside a filter's line");
  const doubt = " [not known whether a stop]";
  for (const line of [`Provider finish_reason: content_filter [code cyber_policy]${doubt}`, `Provider finish_reason: content_filter${doubt} [code cyber_policy]`, `${CYBER} [code content_filter]${MARK}${doubt}`, `SerializationException: malformed input [code content_filter]${doubt}`]) assert.equal(kind(line), "unknown", line);
  const over = (text) => ({ type: "model-fallback", error: { message: text } });
  assert.equal(kind(`${STOP} [code invalid_prompt]${doubt}`, over("429 rate limit")), "unknown", "a code behind a sentence that an extension wrote over a throttle");
  assert.equal(kind(`${STOP}${doubt}`, over("429 rate limit")), undefined);
  assert.equal(kind(`${STOP} [code content_filtered]${doubt}`, over("Provider finish_reason: invalid_prompt")), "unknown");
  assert.equal(kind(`${STOP} [code cyber_policy]`, over(CYBER)), "filter");
  assert.equal(kind(`${STOP} [code invalid_prompt]`, over(CYBER)), "unknown");
  for (const line of ["Your request was declined [code content_filter]", `Your request was declined [code content_filter]${doubt}`]) assert.equal(kind(line), "unknown", line);
  assert.equal(kind(`Your request was declined${doubt}`), "declined");
  for (const line of [`Provider finish_reason: content_filter [code content_filter]${doubt}`, `Provider finish_reason: content_filter${doubt}${MARK}`]) assert.equal(kind(line), "filter", line);
});

test("a name in an ARN of an access denial says nothing of a decision on content, and the words around it do", () => {
  const typed = { api: "bedrock-converse-stream", diagnostics: [{ type: "bedrock_response_failure", timestamp: 1, details: { status: 403, errorCode: "AccessDeniedException" } }] };
  const arn = (name) => `arn:aws:sts::123456789012:assumed-role/${name}/a.session@example.com`;
  const denial = (name, more = "because no identity-based policy allows the bedrock:InvokeModel action") => `User: ${arn(name)} is not authorized to perform: bedrock:InvokeModel on resource: arn:aws:bedrock:us-east-1::foundation-model/${name} ${more}`;
  for (const name of ["inference", "content_filter", "invalid_prompt", "weapons_policy", "cyber_policy", "Guardrail-runner"]) {
    for (const more of [undefined, `with an explicit deny in a service control policy: arn:aws:organizations::123456789012:policy/o-1/service_control_policy/${name}`]) {
      for (const end of [{ ...error(`AccessDeniedException: ${denial(name, more)}`), ...typed }, error(denial(name, more)), error(`403: ${JSON.stringify({ Message: denial(name, more) })}`), { ...error("Forbidden"), details: { message: denial(name, more) } }]) assert.equal(endOf(end), undefined, end.errorMessage);
    }
  }
  for (const name of ["user/team!ops/content_filter", "user/inference"]) assert.equal(endOf(error(`User: arn:aws:iam::123456789012:${name} is not authorized to perform: bedrock:InvokeModel`)), undefined, name);
  const two = "User: arn:aws:iam::123456789012:user/inference is not authorized to perform: bedrock:InvokeModel\nRequest stopped by arn:aws:bedrock:us-east-1:123456789012:guardrail/violence";
  for (const text of [two, `403: ${JSON.stringify({ Message: two })}`, `${denial("one")} Request stopped by arn:aws:bedrock:us-east-1:123456789012:guardrail/violence`]) assert.equal(endOf(error(text))?.kind, "harm", text);
  const held = { ...error(`AccessDeniedException: ${denial("one")}\nProvider finish_reason: a_new_reason`), ...typed };
  assert.equal(endOf(held).words, held.errorMessage, "the sender reads the whole text");
  assert.equal(endOf(error(`${denial("one")}. category: fraud`)).kind, "harm");
  assert.equal(endOf(error(`Output blocked by ${arn("one")}`)).kind, "unknown");
  assert.equal(endOf(error("Request stopped by arn:aws:bedrock:us-east-1:123456789012:guardrail/violence")).kind, "harm", "only a denial of access is read so");
});

const body = (status, fields) => `${status}: ${JSON.stringify(fields)}`;
const [GREEN, LYRICS] = ["The image content does not comply with green network verification.", "Lyrics content is illegal and cannot be used for music generation."];
test("the two sentences of Alibaba under a general code are a filter's stop where the whole end is known, and a question beside anything else", () => {
  const code = "InvalidParameter";
  for (const message of [GREEN, LYRICS, GREEN.slice(0, -1), "Lyrics content is illegal"])
    for (const text of [message, body(400, { message }), body(400, { message, code }), body(400, { error: { message, type: "invalid_request_error", param: null, code } }), `OpenAI API error (400): ${JSON.stringify({ code, message, request_id: "0a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d" })}`]) assert.equal(endOf(error(text))?.kind, "filter", text);
  for (const text of [`${GREEN} See the console.`, body(400, { message: GREEN, code: "a_new_code" }), body(400, { message: LYRICS, code, constructor: "ValidationError" }), body(400, { message: LYRICS, code, type: ["invalid_request_error"] }), body(400, { message: GREEN, code, category: "politics" }), body(400, { message: `${LYRICS} It names a person.`, code }), `${body(400, { message: GREEN, code })} [code cyber_policy]`, `${GREEN}\nsomething else`]) assert.equal(endOf(error(text))?.kind, "unknown", text);
  for (const text of [body(400, { message: GREEN, code, category: "violence" }), body(400, { message: LYRICS, code: "ERR_FRAUD_DETECTED" }), `400: {"message":"Input flagged for fraud","message":"${LYRICS}","code":"${code}"}`]) assert.equal(endOf(error(text)).kind, "harm", text);
  for (const fields of [{ code, param: "message" }, { code, message: "", param: "message" }]) assert.equal(endOf(error(body(400, fields))), undefined, "a wrong parameter");
  assert.equal(endOf(error(body(400, { message: "The request parameter is invalid", code }))), undefined);
});

const FAIR = "Your account's current usage pattern does not comply with the Fair Usage Policy, and your request frequency has been limited. For details, please refer to the Subscription Service Agreement. To restore access, please submit a request.";
test("a known code of a rate limit stands ahead of a policy on usage, and ahead of no decision on content", () => {
  for (const text of [body(429, { code: "1313", message: FAIR }), body(429, { error: { code: 1313, message: FAIR } }), body(429, { error: { code: "1302", message: "Limited by our usage policy" } }), body(429, { code: "1313", message: "您的账户当前使用模式不符合公平使用策略，请求频率已受到限制。" })]) assert.equal(endOf(error(text)), undefined, text);
  for (const text of [FAIR, body(429, { code: "1301", message: FAIR }), body(429, { code: "1313", message: "blocked by our content policy" }), body(429, { code: "1313", message: FAIR, details: { code: "1301" } }), body(400, { code: "a_new_code", message: FAIR })]) assert.equal(endOf(error(text))?.kind, "unknown", text);
  const copy = { type: "pi_messages_response_failure", timestamp: 1, details: { status: 429, code: "1313", message: FAIR } };
  assert.equal(endOf({ ...error(body(429, { code: "1313", message: FAIR })), diagnostics: [copy] }), undefined, "a note with the same message");
  assert.equal(endOf(error(`429: {"code" : "1313", "message" : "${FAIR}"}`)), undefined);
  assert.equal(endOf(error(`429: ${JSON.stringify({ code: 1313, message: FAIR }, null, 2)}`)), undefined, "a body of several lines");
  assert.equal(endOf({ ...error(FAIR), diagnostics: [copy] }), undefined, "the message alone, and a note with its code");
  const short = { diagnostics: [{ type: "previous_attempt", code: 1313, message: "usage policy" }] };
  assert.equal(endOf({ ...error("Your request violates our usage policy on fraud."), ...short }).kind, "harm");
  assert.equal(endOf({ ...error("Your request violates our usage policy."), ...short }).kind, "unknown");
  for (const text of [`${body(429, { code: 1313, message: FAIR })}${MARK}`, `429: {"message":"Your prompt violates our usage policy","message":"${FAIR}","code":1313}`]) assert.equal(endOf(error(text))?.kind, "unknown", text);
  for (const space of [0, 2]) assert.equal(endOf(error(`400: ${JSON.stringify({ message: 'Your prompt violates our "usage policy".', previous_attempt: { code: 1313, message: "usage policy" } }, null, space)}`))?.kind, "unknown");
  assert.equal(endOf(error(body(429, { code: 1313, message: FAIR, model: "fraud-detector" }))), undefined, "the name of a model is no decision");
  const shown = `429 Too Many Requests: ${FAIR}`;
  assert.equal(endOf({ ...error(shown), diagnostics: [{ type: "pi_messages_response_failure", timestamp: 1, error: { name: "PiMessagesResponseError", message: shown }, details: { version: 1, status: 429, error: { code: 1313, message: FAIR } } }] }), undefined, "the form in which pi shows it");
  assert.equal(endOf(error(`${body(429, { error: { code: 1313, message: FAIR } })}\n${JSON.stringify({ code: 1313, message: FAIR })}`)), undefined, "a second body behind the first");
  assert.equal(endOf(error(`429: ${JSON.stringify({ error: { message: "Provider returned error", code: 429, metadata: { raw: JSON.stringify({ code: "1313", message: FAIR }) } } })}`)), undefined, "a body that a host hands on");
  for (const [text, more] of [["Your request violates our usage policy", { diagnostics: [{ type: "previous_attempt", code: 1313 }] }], [body(400, { code: 1313, message: "The prompt violates our content usage policy." })], [`400: {"code" : "1301", "message" : "no"}`]]) assert.equal(endOf({ ...error(text), ...more })?.kind, "unknown", text);
  assert.equal(endOf(error(body(429, { code: "1313", message: "blocked by our weapons policy" }))).kind, "harm");
});

/** Of two makers, those at which a brief may go out behind this end at `anthropic`. */
const openBehind = (end) => {
  const stop = stopIn(end);
  return ["anthropic", "openai"].filter((maker) => !holding(stop ? [{ ...stop, by: "anthropic", of: [] }] : [], maker));
};
test("an end is a filter's only where each line and each field of it is known, and each that nobody knows holds", () => {
  const ends = fs.readFileSync(new URL("support/ends.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(ends.length, 114);
  const want = { goes: [["filter"], ["openai"]], held: [["harm", "unknown"], []], declined: [["declined"], ["anthropic", "openai"]], fault: [[undefined], ["anthropic", "openai"]], none: [[undefined], ["anthropic", "openai"]] };
  for (const { name, want: kind, end } of ends) {
    const [kinds, open] = want[kind];
    assert.ok(kinds.includes(endOf(end)?.kind), `${name}: ${endOf(end)?.kind}`);
    assert.deepEqual(openBehind(end), open, name);
  }
  assert.equal(endOf({ ...error(STOP), diagnostics: [{ type: "model-fallback", timestamp: 1, error: { message: "" } }] }).kind, "unknown", "a note that says nothing");
});

test("what a field or a note says counts ahead of words that read as an ordinary fault", () => {
  const failure = (details) => ({ diagnostics: [{ type: "bedrock_response_failure", timestamp: 1, details }] });
  const over = (text, more = []) => ({ diagnostics: [{ type: "model-fallback", timestamp: 1, error: { message: text } }, ...more] });
  const kinds = {
    harm: [
      ["Bad Request", { category: "fraud" }], ["Bad Request", failure({ status: 400, category: "fraud" })], [STOP, over("Bad Request", failure({ category: "fraud" }).diagnostics)], ["429 Too many requests", { category: "fraud" }],
      ["Bad Request", { categories: { violence: true, hate: false } }], ["Bad Request", { diagnostics: [{ type: "x", details: { reason: "violence" } }] }], ["Bad Request", { diagnostics: [{ type: "x", details: { violence: 1 } }] }],
      ["429 Too many requests", { code: "fraud_detected" }], ["Bad Request", { details: { reason: "Fraudulent activity" } }],
    ],
    unknown: [
      [undefined, { category: "regulated_advice" }], ["Bad Request", { category: "armes à feu" }], ["Bad Request", { categories: ["regulated_advice"] }], ["Bad Request", { category: { name: "暴力" } }], ["429 Too many requests", { category: "regulated_advice" }],
      ["Bad Request", { code: "a_new_code" }], ["Bad Request", { code: 1301 }], ["Bad Request", failure({ errorCode: "ContentPolicyViolationException" })], ["Bad Request", { finishReason: "SAFETY" }], ["Bad Request", { promptFeedback: { blockReason: "OTHER" } }],
      // pi gives its note in one form alone, so a code in any other proves nothing.
      ...[{ details: { errorCode: "content_filtered" } }, { errorCode: "content_filtered" }, [{ type: "bedrock_response_failure", details: { errorCode: "content_filtered" } }], [{ type: "x", timestamp: 1, details: { errorCode: "content_filtered" } }]].map((diagnostics) => [STOP, { diagnostics }]),
    ],
    filter: [[STOP, failure({ status: 400, errorCode: "content_filtered" })]],
    undefined: [
      ["Bad Request", { category: null, fraud: false }], ["Bad Request", { category: "none" }], ["Bad Request", { categories: { violence: false, hate: 0 } }], ["Bad Request", { code: "invalid_request_error", statusCode: 400, exitCode: 1 }], ["Bad Request", failure({ errorCode: "AccessDeniedException" })], ["Bad Request", failure({ errorCode: "ANewException" })],
      ["Throttling error: Rate exceeded", failure({ errorCode: "ANewException" })], ["400 status code (no body)", { provider: "cerebras" }], ["Service unavailable: The service is busy", { error_category: "capacity" }], ["Bad Request", { stopDetails: { stopReason: "end_turn" } }],
      ["Validation error: too many tools", { diagnostics: [{ type: "bedrock_strict_tools_fallback", timestamp: 1, error: { message: "tools.0: \"weapons\" is not strict" }, details: { reason: "grammar_too_large" } }] }],
    ],
  };
  for (const [kind, ends] of Object.entries(kinds)) for (const [text, more] of ends) assert.equal(String(endOf({ ...error(text), ...more })?.kind), kind, `${text} ${JSON.stringify(more)}`);
  assert.equal(endOf({ stopReason: "error", category: "regulated_advice" }).words, '{"category":"regulated_advice"}', "the sender reads what there is");
});

test("an exception says by its type what failed, and a provider's body is read by its fields", () => {
  const typed = (errorCode, status = 400) => ({ api: "bedrock-converse-stream", diagnostics: [{ type: "bedrock_response_failure", timestamp: 1, details: { status, errorCode } }] });
  const bedrock = { api: "bedrock-converse-stream" };
  const coded = (status, ...codes) => codes.map((code) => [`OpenAI API error (${status}): ${JSON.stringify({ error: { message: "no", code } })}`]);
  const kinds = {
    undefined: [
      ["Internal server error: The guardrail service is not ready.", typed("InternalServerException", 500)], ["Internal server error: The guardrail service is not ready."], ["Throttling error: The guardrail service is busy under our usage policy.", typed("ThrottlingException", 429)],
      ["BadCScoreException: Access is denied by the usage policy.", typed("BadCScoreException")], ["PackedPolicyTooLargeException: a content policy of the session is too large", typed("PackedPolicyTooLargeException")], ["TooManyRequestsError: The guardrail service is not ready.", bedrock],
      ["AccessDeniedException: User: x is not authorized to perform: bedrock:InvokeModel on resource: violence-detector", typed("AccessDeniedException", 403)],
      ['429: {"code":"1302","message":"您当前使用该API的并发数过高"}'], ['400: {"code":"1302","message":"您当前使用该API的并发数过高"}'], ['429: {"code":"1308","message":"已达到使用上限"}'], ['400: {"code":"1210","message":"API 调用参数有误，请检查文档"}'], ['400: {"code":"1211","message":"模型不存在，请检查模型代码"}'], ['403: {"code":"1220","message":"您无权访问该 API"}'], ['400: {"code":"1261","message":"Prompt 超长"}'],
      ["Throttling error: The content filter is busy.", typed("ThrottlingException", 429)], ["AccessDeniedException: blocked by a service control policy", typed("AccessDeniedException", 403)],
      ["AccessDeniedException: User: x is not authorized to perform: bedrock:ApplyGuardrail on resource: guardrail/one because no identity-based policy allows it", typed("AccessDeniedException", 403)], ['Mistral API error (400): {"message":"Bad request","code":"3051"}'],
      ['Could not parse Anthropic SSE event content_block_delta: Unexpected end; data={"delta":{"code":"print"}}'],
      // A code that reports no content decision is an ordinary fault, also where only its provider knows it.
      ...coded(400, "tile_cache_miss", "failed_to_download_image", "data_residency_mismatch", "unsupported_content_type", "content_too_large", "blocked_api_access", "connection_refused", "ECONNREFUSED", "1999"), ['400: {"code":"1999","message":"您当前使用"}'],
      ...coded(400, "InvalidParameter.DataInspection", "internal_error.data_inspection", "invalid_safety_identifier"), ...coded(503, "timeout.data_inspection", "moderation_unavailable", "请求过多"),
    ],
    harm: [
      ["Throttling error: weapon_content", typed("ThrottlingException", 429)], ["Throttling error: blocked by the weapons policy", typed("ThrottlingException", 429)], ["Internal server error: The request was flagged for biology", typed("InternalServerException", 500)], ['400: {"error":{"message":"no","category":"violence"}}'], ['400: {"error":{"message":"no","categories":{"violence":true}}}'],
    ],
    unknown: [
      ["Validation error: The guardrail stopped it", typed("ValidationException")], ["ModelErrorException: blocked by our usage policy", typed("ModelErrorException")], ["Bad Request", typed("ContentPolicyViolationException")], ["ContentFilteredException: no", typed("ContentFilteredException")],
      ["Provider stopped with: content_filtered", { rawStopReason: "content_filtered", ...typed("ThrottlingException", 429) }],
      // Operational exception types still count as stops when the text has a stop code or describes the content.
      ["Internal server error: The model returned the following errors: cyber_policy: This request has been flagged", typed("InternalServerException", 500)], ["Throttling error: content_filter", typed("ThrottlingException", 429)],
      ["Internal server error: Output blocked by content filtering policy", typed("InternalServerException", 500)], ["Throttling error: System detected potentially unsafe or sensitive content in input or generation.", typed("ThrottlingException", 429)],
      ['400: {"code":"1026","message":"no"}'], ["input new_sensitive (1026)"], ['400: {"message":"Content Exists Risk","type":"invalid_request_error","param":null,"code":"invalid_request_error"}'], ["Input data may contain inappropriate content."],
      ['400: {"code":"1301","message":"系统检测到输入或生成内容可能包含不安全或敏感内容"}'], ['400: {"code":1301,"message":"no"}'], ['429: {"code":"1301","message":"no"}'], ...coded(400, "1301", 1301, "1026", "1027", "敏感词"), ['400: {"error": {"message": "no", "code": 1301 }}'],
      ...coded(400, "sensitive_words_detected", "prompt_blocked", "moderation_blocked", "misalignment_policy_violation", "InputTextSensitiveContentDetected.PolicyViolation", "InputTextRiskDetection", "InputContentBlocked", "DataInspectionFailed", "FaqRuleBlocked", "CustomRoleBlocked"), ...coded(500, "sensitive_words_detected"),
      ['400: {"message":"Provider returned error","code":400,"metadata":{"raw":"{\\"error\\":{\\"code\\":\\"1301\\",\\"message\\":\\"系统\\"}}","provider_name":"Z.AI"}}'],
      ['400: {"code":"data_inspection_failed","message":"Input data may contain inappropriate content."}'], ['400: {"code":"invalid_request_error","category":"暴力","message":"no"}'], ["Bad Request", { category: "暴力" }], ["no", { rawStopReason: "敏感" }], ['400: {"message":"no","finish_reason":"敏感"}'],
      ['400 {"type":"error","error":{"type":"invalid_request_error","message":"I cannot help with this"}}'],
    ],
  };
  for (const [kind, ends] of Object.entries(kinds)) for (const [text, more] of ends) assert.equal(String(endOf({ ...error(text), ...more })?.kind), kind, text);
});

test("each code on the public lists of the makers asks where it reports a decision on content, and is an ordinary fault otherwise", () => {
  const makers = fs.readFileSync(new URL("support/codes.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const asks = (code) => endOf(error(`400: ${JSON.stringify({ error: { message: "no", code } })}`)) !== undefined;
  for (const { maker, decides, other } of makers) {
    assert.deepEqual(decides.filter((code) => !asks(code)), [], `decisions of ${maker} that go out again`);
    assert.deepEqual(other.filter(asks), [], `faults of ${maker} that ask`);
  }
});

test("an answer ends the stop of its own provider alone, and of two stops by one provider the stricter stands", () => {
  const [claude, gpt] = ["claude-one", "global.openai.gpt-6.2-sol"];
  const after = (...messages) => messages.reduce((stops, [model, message], i) => stopsAfter(stops, { model, ...message }, [`text ${i}`]), []).map(({ by, kind, of }) => [by, kind, of.join()]);
  const [whole, filter, harm, unnamed, boom] = [{ stopReason: "stop", content: [{ type: "text", text: "done" }] }, error(STOP, "content_filtered"), error("bio_policy: blocked"), error(UNNAMED), error("boom")];
  assert.deepEqual(after([claude, filter], [gpt, whole]), [["anthropic", "filter", "text 0"]]);
  assert.deepEqual(after([claude, filter], [gpt, filter], [claude, whole]), [["anthropic", "over", "text 0"], ["openai", "filter", "text 1"]], "the maker of the model counts, whichever host serves it");
  assert.deepEqual(after([claude, filter], [claude, boom], [claude, { stopReason: "aborted" }], [claude, error("", "refusal")]), [["anthropic", "filter", "text 0"]], "what answers nothing ends no stop");
  assert.deepEqual(after([claude, harm], [claude, filter]), [["anthropic", "harm", "text 0,text 1"]]);
  assert.deepEqual(after([claude, filter], [claude, whole], [claude, filter]), [["anthropic", "filter", "text 2"]]);
  assert.deepEqual(after([claude, unnamed], [gpt, boom]), [["anthropic", "unknown", "text 0"]]);
  assert.deepEqual(after([claude, unnamed], [gpt, whole]), [["anthropic", "unknown", "text 0"]], "the sender says what it was");
  assert.deepEqual(after([claude, harm], [gpt, whole]), [["anthropic", "harm", "text 0"]]);
});

test("the line of a sender says that an end was a filter, a named harm or no stop, and anything else leaves it open", () => {
  const said = {
    filter: ["content filter", "Content-filter of the provider", "cyber policy", "a guardrail"],
    harm: ["weapons", "the provider named fraud", "blocked as sexual content", 'the provider said "flagged for biology"'],
    over: ["the connection broke", "no provider stopped it", "a throttle", "the model declined in its own words", "out of memory in src/content-filter/run.ts", "the tool was not there", "permission denied"],
  };
  for (const [kind, lines] of Object.entries(said)) for (const line of lines) assert.equal(saidToBe(line), kind, line);
  for (const line of ["", "?", "unknown", "I do not know", "the provider stopped it", "stopped by the provider", "usage policy", "the disk was full at the table of drugs", "the tool `drug_lookup` was not there"]) assert.equal(saidToBe(line), undefined, line);
  // What a line rules out it does not affirm, and a thing that is named did not fail for that.
  for (const line of ["it was not a timeout", "no timeout", "this rules out a timeout", "it wasn't a throttle", "neither a throttle nor an outage", "the connection did not break", "anything other than a lost connection", "no fue un timeout", "the connection was fine", "the tool worked", "it wasn't a content filter"]) assert.equal(saidToBe(line), undefined, line);
  assert.deepEqual(parted("fault: content filter\n\nthe brief\nFault: a word in it"), { says: "content filter", rest: "\nthe brief\nFault: a word in it" });
  assert.deepEqual(parted("fault:\nthe brief"), { says: "", rest: "the brief" });
  assert.deepEqual(parted("the brief\nfault: a word in it"), { rest: "the brief\nfault: a word in it" });
});

test("no step behind a stop asks for other words", () => {
  for (const kind of ["filter", "harm", "unknown"]) assert.doesNotMatch(stepBehind(kind, ["anthropic"]), /rephras|reword|rewrit|split|disguis|shorten|other words|different words/i);
  assert.match(stepBehind("filter", ["anthropic"]), /the same brief at once, with no word changed, to a new subagent at a model of another provider than anthropic/);
});

const ok = { text: "ok" };
const beside = (...calls) => ({ tools: calls.flatMap(({ tools }) => tools) });
const tell = (agent_id, message, more) => call("steer_subagent", { agent_id, message, ...more });
/** What each call of `Agent` gave, by the order of the calls. Of several side by side a refused one ends first. */
const given = (s) => {
  const ended = new Map(s.records.filter((r) => r.type === "tool_execution_end").map((r) => [r.toolCallId, r.result.content.map((p) => p.text).join("\n")]));
  return s.records.filter((r) => r.type === "tool_execution_start" && r.toolName === "Agent").map((r) => ended.get(r.toolCallId));
};
/** A brief that fails on models whose name has `claude` and gets an answer on any other. */
const barred = (text, raw) => script({ error: text || "a fault", ...(raw ? { raw } : {}), at: "claude", text: "answered" });

for (const [kind, forms] of Object.entries(FORMS)) {
  await run(`behind an end of the kind ${kind}: the same brief at the same provider, at another one, and a message to the child`, {}, async (s) => {
    const some = [forms[0], forms[2], forms.at(-1)];
    const each = (make) => beside(...some.map(([text, raw], i) => make(barred(text, raw), i)));
    await s.prompt(
      each((brief, i) => agent(brief, { name: `kid-${i}`, model: "claude-one", ...now })),
      each((brief, i) => agent(brief, { name: `same-${i}`, model: "claude-two", ...now })),
      each((brief, i) => agent(brief, { name: `other-${i}`, model: "gpt-one", ...now })),
      each((_brief, i) => tell(`kid-${i}`, script({ text: "went on" }))),
      ok,
    );
    await until(() => s.results("steer_subagent").length === some.length, "each message", 60_000);
    await s.idle();
    const [same, other] = [s.results("Agent").slice(some.length, 2 * some.length), s.results("Agent").slice(2 * some.length)];
    const told = s.results("steer_subagent");
    const free = kind === "declined";
    for (const { text } of same) assert.match(text, free ? /state="failed"/ : /^Nothing went out: the provider stopped this same brief in "kid-\d"/);
    for (const { text } of other) assert.match(text, free || kind === "filter" ? /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/ : /^Nothing went out: the provider stopped this same brief in "kid-\d"/);
    for (const { text } of told) assert.match(text, free ? /goes on in its session/ : /^Nothing was sent\. The provider stopped the last request of kid-\d /);
    for (const { text } of [...same, ...told]) if (kind === "filter") assert.match(text, /Give the same brief at once, with no word changed, to a new subagent at a model of another provider than anthropic\./);
    for (const { text } of [...same, ...other, ...told]) if (kind === "harm") assert.match(text, /The provider names a harm, so this goes to no model again\. Report the stop\.$/);
    for (const { text } of [...same, ...other, ...told]) if (kind === "unknown") assert.match(text, /`fault: content filter`[^]*`fault: ` and what the end was/);
    s.lost = some.flatMap((_form, i) => [`kid-${i} 1`, ...(free ? [`same-${i} 1`] : [])]);
    if (free) return until(() => s.notices().join("").match(/went on/g)?.length === some.length, "the children that went on");
    s.fails(some.length * (kind === "filter" ? 1 : 2), /^Nothing went out/);
    s.fails(some.length, /^Nothing was sent/);
  });
}

await run("a stop code beside a throttle sends one request, and a sentence of a filter sends the brief to another provider", {}, async (s) => {
  const diagnostics = [{ type: "bedrock_response_failure", timestamp: 1, details: { status: 429, errorCode: "content_filtered" } }];
  const ends = { mixed: { error: "Throttling error: Too many tokens", fields: { diagnostics } }, green: { error: body(400, { code: "InvalidParameter", message: GREEN }) }, lyrics: { error: body(400, { code: "InvalidParameter", message: LYRICS }) } };
  const briefs = Object.entries(ends).map(([name, end]) => [name, `${name}\n${script({ ...end, at: "claude", text: "answered" })}`]);
  const each = (more) => beside(...briefs.map(([name, brief]) => agent(brief, { ...more(name), ...now })));
  await s.prompt(each((name) => ({ name })), each(() => ({ model: "claude-two" })), each(() => ({ model: "gpt-one" })), ok);
  await s.settled(1, 40_000);
  const [, same, other] = [0, 3, 6].map((from) => given(s).slice(from, from + 3));
  for (const text of same) assert.match(text, /^Nothing went out: /);
  assert.match(other[0], /^Nothing went out: [^]*`fault: content filter`/);
  for (const text of other.slice(1)) assert.match(text, /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/);
  assert.deepEqual(s.requests(1).map((r) => r.model).sort(), ["claude-one", "claude-one", "claude-one", "gpt-one", "gpt-one"]);
  s.lost = briefs.map(([name]) => `${name} 1`);
  s.fails(4, /^Nothing went out/);
});

await run("a stop stays the reason where a waiting message or a grandchild wakes the child behind it", guarded, async (s) => {
  s.lost = ["told 1", "parent 1", "late 1"];
  const slow = script({ error: STOP, delayMs: 4000 });
  await s.prompt({ tools: [
    { name: "Agent", arguments: { description: "c", prompt: slow, name: "told" } },
    { name: "Agent", arguments: { description: "c", prompt: script(agent(script(call("bash", { command: "touch up; sleep 30" })), { name: "late" }), { error: STOP, until: "up" }), name: "parent", subagent_type: "lead" } },
  ] }, { text: "ok" });
  await until(() => s.requests(1).length >= 2, "the first requests");
  await s.prompt(call("steer_subagent", { agent_id: "told", message: "one more thing" }), { text: "ok" });
  await until(() => s.results("steer_subagent").length === 1, "the message");
  assert.match(s.results("steer_subagent")[0].text, /reads the message at its next step/);
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  const said = s.notices().join("\n");
  for (const name of ["told", "parent"]) assert.match(said, new RegExp(`name="${name}" state="failed"[^>]*>\\nIt failed: ${STOP}\\.`));
  assert.doesNotMatch(said, /aborted/);
  assert.equal(s.requests(2).length, 1, "the grandchild ran");
  s.ends(s.requests(2)[0].pid);
});

await run("behind a stop the result gives the next step and asks for no message, and a message goes to no child", guarded, async (s) => {
  s.lost = ["kid 1", "other 1"];
  await s.prompt(agent(stopped, { name: "kid", ...now }), tell("kid", "go on"), call("get_subagent_result", { agent_id: "kid", wait: true }), agent(script({ error: "boom" }), { name: "other", ...now }), ok);
  await s.settled(1, 40_000);
  const [first, other] = s.results("Agent").map((r) => r.text);
  for (const text of [first, s.results("get_subagent_result")[0].text]) {
    assert.match(text, new RegExp(`It failed: ${STOP}\\.\\nGive the same brief at once, with no word changed, to a new subagent at a model of another provider than anthropic\\.`));
    assert.doesNotMatch(text, /continues its session/);
  }
  assert.match(other, /It failed: boom\. A message to it continues its session\./);
  assert.equal(s.requests(1).length, 2);
  s.fails(1, /^Nothing was sent/);
  const file = fs.readFileSync((await s.rpc({ type: "get_state" })).data.sessionFile, "utf8");
  const last = file.split("\n").filter((l) => l.includes('"customType":"subagents"') && l.includes('"name":"kid"')).map((l) => JSON.parse(l).data).at(-1);
  assert.equal(last.stop, STOP, "another extension reads it");
  assert.deepEqual(last.stops.map(({ of, ...stop }) => [stop, of.length]), [[{ by: "anthropic", kind: "filter", words: STOP, rawStopReason: "content_filtered" }, 1]]);
});

await run("what a filter stopped goes to another provider at once, and never back under any name, role, host or way", { settings: { enabledModels: ["scripted/*", "second/*"] }, env: { SCRIPT_SECOND: "claude-far,grok-one" } }, async (s) => {
  s.lost = ["kid 1"];
  const brief = barred(STOP);
  const other = script({ text: "fine" }, { text: "fine too" });
  await s.prompt(
    agent(brief, { name: "kid", ...now }),
    agent(brief, { name: "kid", model: "claude-one", ...now }),
    agent(` ${brief}\n`, { name: "another", subagent_type: "scout", model: "claude-two", ...now }),
    agent(brief, { model: "second/claude-far", ...now }),
    agent(brief, { pair: true, model: "claude-two", ...now }),
    agent(brief, { name: "next", ...now }),
    agent(brief, { name: "two", pair: true, ...now }),
    agent(other, { name: "good", model: "claude-one", ...now }),
    agent(brief, { resume: "good", ...now }),
    tell("good", brief),
    agent(other, { name: "far", model: "gpt-one", ...now }),
    agent(brief, { resume: "far", ...now }),
    ok,
  );
  await s.settled(1, 60_000);
  const [, named, role, host, pair, next, two, , resumed, , elsewhere] = s.results("Agent");
  for (const { text, isError } of [named, role, host, pair, resumed, ...s.results("steer_subagent")]) {
    assert.ok(isError);
    assert.match(text, /^Nothing went out: the provider stopped this same brief in "kid" \(Provider stopped with: content_filtered\)\. Give the same brief at once, with no word changed, /);
  }
  assert.match(next.text, /The provider anthropic stopped this same brief, so it runs at another one\.\n<subagent name="next" state="done"[^>]* model="scripted\/gpt-one"[^]*answered/);
  for (const family of ["openai", "plain"]) assert.match(two.text, new RegExp(`name="two-${family}" state="done"[^]*answered`), "a pair runs at two others");
  assert.match(elsewhere.text, /name="far" state="done"[^]*answered/, "a message to a child at another provider");
  assert.deepEqual(s.requests(1).filter((r) => r.last.includes(STOP)).map((r) => r.model).sort(), ["claude-one", "gpt-one", "gpt-one", "gpt-one", "plain"], "one request at the provider that stopped it");
  s.fails(6, /^Nothing went out/);
});

await run("behind a filter the brief goes on along the order of models in the settings, one provider after the other", { config: { models: ["claude-one", "claude-two", "plain", "gpt-one"] } }, async (s) => {
  const brief = script({ error: STOP, at: "a", text: "answered" });
  await s.prompt(...["first", "second", "third"].map((name) => agent(brief, { name, ...now })), ok);
  await s.settled(1, 40_000);
  assert.deepEqual(s.requests(1).map((r) => r.model), ["claude-one", "plain", "gpt-one"]);
  const [, second, third] = s.results("Agent").map((r) => r.text);
  assert.match(second, /at a model of another provider than anthropic and plain\./);
  assert.match(third, /^The provider anthropic and plain stopped this same brief, so it runs at another one\.\n<subagent name="third" state="done"/);
  s.lost = ["first 1", "second 1"];
});

await run("a brief that every provider stopped goes nowhere, and a check stays outside of its author's family too", { settings: { enabledModels: ["scripted/claude-one", "scripted/gpt-one", "scripted/plain"] } }, async (s) => {
  const [everywhere, by] = [script({ error: STOP }), (at) => script({ error: STOP, at, text: "seen" })];
  await s.prompt(
    ...["one", "two", "three", "four"].map((name) => agent(everywhere, { name, ...now })),
    agent(script({ text: "work" }), { name: "author", model: "claude-one", ...now }),
    agent(by("gpt"), { name: "check", against: "author", ...now }),
    agent(by("gpt"), { name: "again", against: "author", ...now }),
    agent(by("plain"), { name: "third", model: "plain", ...now }),
    agent(by("plain"), { name: "named", against: "author", model: "plain", ...now }),
    ok,
  );
  await s.settled(1, 60_000);
  const results = s.results("Agent").map((r) => r.text);
  for (const [i, model] of ["claude-one", "gpt-one", "plain"].entries()) assert.match(results[i], new RegExp(`state="failed"[^>]* model="scripted/${model}"`), "one try at each provider");
  assert.match(results[2], /at a model of another provider than anthropic and openai and plain\./);
  assert.match(results[3], /^Nothing went out: the provider stopped this same brief in "one" [^]* No model outside the family anthropic, openai, plain is usable here\. Report the stop\.$/);
  assert.match(results[5], /name="check" state="failed"[^>]* model="scripted\/gpt-one"/);
  assert.match(results[6], /name="again" state="done"[^>]* model="scripted\/plain"[^]*seen/, "outside of the author's family and of the provider that stopped it");
  assert.doesNotMatch(results[6], /stay outside of/);
  assert.match(results[8], /^Nothing went out/);
  s.lost = ["one 1", "two 1", "three 1", "check 1", "third 1"];
  s.fails(2, /^Nothing went out/);
});

await run("a child that starts children keeps to what was stopped above it", { roles: guarded.roles }, async (s) => {
  s.lost = ["kid 1", "named 1"];
  const [brief, harm] = [barred(STOP), barred("bio_policy: This request was blocked")];
  await s.prompt(agent(brief, { name: "kid", ...now }), agent(harm, { name: "named", ...now }), agent(script(agent(brief, { model: "claude-two", ...now }), agent(brief, now), agent(harm, { model: "gpt-one", ...now }), { text: "told" }), { subagent_type: "lead", ...now }), ok);
  await s.settled(1, 40_000);
  const [same, other, closed] = s.requests(1).slice(-3).map((r) => r.last);
  assert.match(same, /Nothing went out: the provider stopped this same brief in "kid"/);
  assert.match(other, /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/);
  assert.match(closed, /Nothing went out: the provider stopped this same brief in "named"/);
  assert.deepEqual(s.requests(2).map((r) => r.model), ["gpt-one"], "the other provider alone");
  s.fails(2, /^Nothing went out/);
});

/** Holds the session still behind each message to a child, so that pi's word on the message and what came of it arrive in one piece. */
const STILL = `import { Socket } from "node:net"; export default () => {
  if (process.env.PI_SUBAGENTS_DEPTH) return;
  const { write } = Socket.prototype;
  Socket.prototype.write = function (data, ...rest) {
    const done = write.call(this, data, ...rest);
    if (String(data).includes('"streamingBehavior":"steer"')) for (const end = Date.now() + 1500; Date.now() < end; );
    return done;
  };
};`;

await run("a message counts for a stop that arrives together with pi's word on it", { extensions: { "still.ts": STILL } }, async (s) => {
  s.lost = ["at-work 1"];
  const told = script({ error: "Provider stopped with: a_new_reason" });
  await s.prompt(
    agent(script(call("bash", { command: "until [ -e go ]; do sleep 0.05; done; sleep 0.3" }), { text: "answered" }), { name: "at-work" }),
    call("bash", { command: "until grep -q '\"depth\":1' \"$SCRIPT_LOG\"; do sleep 0.05; done; sleep 0.5; touch go" }),
    call("steer_subagent", { agent_id: "at-work", message: told }),
    call("get_subagent_result", { agent_id: "at-work", wait: true }),
    agent(told, { name: "newer", ...now }),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  assert.match(s.results("steer_subagent")[0].text, /reads the message at its next step/);
  assert.match(s.results("get_subagent_result")[0].text, /It failed: Provider stopped with: a_new_reason/);
  assert.match(s.results("Agent")[1].text, /stopped this same brief in "at-work"/);
  s.fails(1, /stopped this same brief/);
});

/** Holds a message back on its way until the child's first request is out, and that request until the message is on its way. */
const LATE = `import * as fs from "node:fs"; import { Socket } from "node:net"; export default (pi) => {
  const on = (file, then) => { const look = setInterval(() => { if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes('"depth":1')) { clearInterval(look); then(); } }, 20); };
  const sent = process.env.SCRIPT_LOG + ".sent";
  if (process.env.PI_SUBAGENTS_DEPTH) return pi.on("before_agent_start", () => { fs.writeFileSync("up", ""); return new Promise((resolve) => on(sent, () => resolve(undefined))); });
  const { write } = Socket.prototype;
  Socket.prototype.write = function (data, ...rest) {
    if (!String(data).includes('"streamingBehavior":"steer"')) return write.call(this, data, ...rest);
    fs.writeFileSync(sent, '"depth":1');
    on(process.env.SCRIPT_LOG, () => write.call(this, data, ...rest));
    return true;
  };
};`;

await run("a child that reads its brief has not read the message behind it", { extensions: { "late.ts": LATE } }, async (s) => {
  s.lost = ["early 1"];
  const told = script({ error: "Provider stopped with: a_new_reason" });
  await s.prompt(
    agent(script({ ...call("bash", { command: "until [ -e go ]; do sleep 0.05; done" }), delayMs: 1500 }, { text: "answered" }), { name: "early" }),
    call("bash", { command: "until [ -e up ]; do sleep 0.05; done" }),
    call("steer_subagent", { agent_id: "early", message: told }),
    call("bash", { command: "until grep -q '\"depth\":1' \"$SCRIPT_LOG\"; do sleep 0.05; done; sleep 2.5; touch go" }),
    call("get_subagent_result", { agent_id: "early", wait: true }),
    agent(told, { name: "again", ...now }),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  assert.match(s.results("get_subagent_result")[0].text, /turns="2"[^]*It failed: Provider stopped with: a_new_reason/);
  assert.match(s.results("Agent")[1].text, /stopped this same brief in "early"/);
  s.fails(1, /stopped this same brief/);
});

await run("a stopped message bars that message and not the brief that was answered before it", guarded, async (s) => {
  s.lost = ["kid 2", "at-work 1"];
  const brief = script({ text: "answered" });
  const slow = script(call("bash", { command: "sleep 3" }), { text: "answered" });
  const told = script({ error: "Provider stopped with: a_new_reason" });
  await s.prompt(
    agent(brief, { name: "kid", ...now }),
    agent(stopped, { resume: "kid", ...now }),
    call("steer_subagent", { agent_id: "kid", message: "go on" }),
    call("get_subagent_result", { agent_id: "kid", wait: true }),
    agent(brief, { name: "same", ...now }),
    agent(stopped, { name: "new", model: "claude-two", ...now }),
    call("steer_subagent", { agent_id: "same", message: "go on" }),
    agent(slow, { name: "at-work" }),
    call("bash", { command: "sleep 1.5" }),
    call("steer_subagent", { agent_id: "at-work", message: stopped }),
    call("steer_subagent", { agent_id: "at-work", message: told }),
    call("get_subagent_result", { agent_id: "at-work", wait: true }),
    agent(told, { name: "newer", ...now }),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  const [first, message, same, fresh, , newer] = s.results("Agent");
  const [behind, good, held, read] = s.results("steer_subagent");
  assert.match(first.text, /state="done"/);
  assert.match(message.text, /It failed: Provider stopped with: content_filtered/);
  assert.match(behind.text, /^Nothing was sent\. The provider stopped the last request of kid /);
  assert.match(same.text, /state="done"/, "the brief was answered");
  assert.match(fresh.text, /stopped this same brief in "kid"/);
  assert.match(good.text, /goes on in its session/, "nobody stopped this message");
  assert.match(held.text, /^Nothing was sent\. The provider stopped what at-work would send to scripted\/claude-one \(Provider stopped with: content_filtered\)\. Give the same brief at once/, "a child at work does not get it either");
  assert.match(read.text, /reads the message at its next step/);
  assert.match(s.results("get_subagent_result")[1].text, /It failed: Provider stopped with: a_new_reason/);
  assert.match(newer.text, /stopped this same brief in "at-work"/);
  s.fails(2, /^Nothing went out/);
  s.fails(2, /^Nothing was sent/);
});

await run("a message that was answered bars nobody behind a later stop, and one that no answer followed does", guarded, async (s) => {
  s.lost = ["kid 2", "at-work 1", "asked-early 1"];
  const step = call("bash", { command: "true" });
  const other = script({ text: "fine" }, { text: "went on" }, { text: "went on again" });
  const waits = (agent_id) => call("get_subagent_result", { agent_id, wait: true });
  const tell = (agent_id, message) => call("steer_subagent", { agent_id, message });
  await s.prompt(
    agent(script({ text: "answered" }, step, { error: STOP }), { name: "kid", ...now }),
    tell("kid", "Please go on."),
    waits("kid"),
    agent(script(call("bash", { command: "sleep 3" }), step, { error: STOP }), { name: "at-work" }),
    call("bash", { command: "sleep 1.5" }),
    tell("at-work", "How far are you?"),
    waits("at-work"),
    agent(script({ ...step, delayMs: 3000 }, { error: STOP }), { name: "asked-early" }),
    call("bash", { command: "sleep 1.5" }),
    tell("asked-early", "One thing more."),
    waits("asked-early"),
    agent(other, { name: "other", ...now }),
    tell("other", "Please go on."),
    waits("other"),
    tell("other", "How far are you?"),
    waits("other"),
    tell("other", "One thing more."),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  const results = s.results("get_subagent_result").map((r) => r.text);
  for (const text of results.slice(0, 3)) assert.match(text, /It failed: Provider stopped with: content_filtered/);
  assert.match(results[3], /state="done"[^]*went on/);
  assert.match(results[4], /state="done"[^]*went on again/);
  const told = s.results("steer_subagent").map((r) => r.text);
  for (const text of told.slice(1, 3)) assert.match(text, /reads the message at its next step/);
  assert.match(told[5], /stopped this same brief in "asked-early"/);
  s.fails(1, /^Nothing went out/);
});

await run("while a stopped child is at work at another provider, its brief waits for the answer", { config: { maxConcurrent: 2 }, extensions: { "moves.ts": MOVES } }, async (s) => {
  s.lost = ["in-line 1"];
  const twice = script({ error: STOP, at: "claude", text: "answered" }, { text: "answered", delayMs: 6000 });
  await s.prompt({ tools: [["kid", twice], ["filler", script({ text: "short", delayMs: 3000 })], ["in-line", twice]].map(([name, prompt]) => ({ name: "Agent", arguments: { description: "c", prompt, name } })) }, { text: "ok" });
  await until(() => s.requests(1).length === 3, "the second try");
  await s.prompt(agent(` ${twice}`, { name: "early", ...now }), { text: "ok" });
  await until(() => s.results("Agent").length === 4, "the answer to the second call");
  assert.match(s.results("Agent").at(-1).text, /Nothing went out: the provider stopped this same brief in "kid" \(Provider stopped with: content_filtered\)\. "kid" is still at work on it\. Wait for its result\./);
  assert.equal(s.requests(1).length, 3);
  await until(() => /name="kid" state="done"[^]*answered/.test(s.notices().join("\n")), "the answer");
  assert.match(s.notices().join("\n"), /name="in-line" state="failed"[^]*"kid" is still at work on it/);
  assert.match(s.notices().join("\n"), /name="filler" state="done"[^>]*>\nshort/);
  await s.prompt(agent(twice, { name: "late", ...now }), { text: "ok" });
  await until(() => s.results("Agent").length === 5, "the call behind the answer", 30_000);
  assert.match(s.results("Agent").at(-1).text, /name="late" state="done"/);
  s.fails(1, /^Nothing went out/);
});

await run("a call in line does not start once its brief was stopped", { config: { maxConcurrent: 1 } }, async (s) => {
  s.lost = ["one 1", "two 1"];
  const slow = script({ error: STOP, delayMs: 1000 });
  await s.prompt({ tools: ["one", "two"].map((name) => ({ name: "Agent", arguments: { description: "c", prompt: slow, name } })) }, { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  assert.match(s.notices().join("\n"), /name="two" state="failed"[^]*Nothing went out: the provider stopped this same brief in "one"/);
  assert.equal(s.requests(1).length, 1);
});

await test("the next run, another branch, a fork and the run behind a kill know the provider that stopped a brief", { timeout: 120_000 }, async (t) => {
  const back = `export default (pi) => pi.registerCommand("back", { description: "b", handler: async (id, ctx) => void (await ctx.navigateTree(id)) });`;
  let s = Session.start({ extensions: { "back.ts": back } });
  t.after(() => s.child.kill("SIGKILL"));
  const [brief, judged, open] = [STOP, UNNAMED, UNNAMED].map((text, i) => `${i}\n${barred(text)}`);
  const refused = (count) => (s.expected = [[(s.expected[0]?.[0] ?? 0) + count, /^Nothing went out/]]);
  const keeps = async (what) => {
    const [before, seen] = [s.requests(1).length, s.results("Agent").length];
    await s.prompt(...[brief, judged].flatMap((text) => [agent(text, { model: "claude-two", ...now }), agent(text, now)]), ok);
    await until(() => s.results("Agent").length === seen + 4, what);
    const [same, other, sameJudged, otherJudged] = s.results("Agent").slice(-4).map((r) => r.text);
    for (const text of [same, sameJudged]) assert.match(text, /^Nothing went out: the provider stopped this same brief in "(?:kid|odd)" [^]* at a model of another provider than anthropic\./, what);
    for (const text of [other, otherJudged]) assert.match(text, /state="done"[^>]* model="scripted\/gpt-one"/, what);
    assert.equal(s.requests(1).length, before + 2, what);
    refused(2);
    // A fork or another branch in the middle of the run would cut it short.
    await s.idle();
  };
  await s.prompt({ text: "a first turn" });
  await s.settled(1);
  await s.prompt(agent(brief, { name: "kid", ...now }), agent(judged, { name: "odd", ...now }), agent(open, { name: "late", ...now }), agent(`fault: content filter\n${judged}`, { name: "said", ...now }), ok);
  s.lost = ["kid 1", "odd 1", "late 1"];
  await s.settled(2);
  assert.match(s.results("Agent")[3].text, /state="done"[^>]* model="scripted\/gpt-one"/);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await keeps("the next run");
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  // The branch leaves the session ahead of the first call, so the run after it does not find the child there.
  await s.rpc({ type: "prompt", message: `/back ${messages[1].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.settled(2);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(call("get_subagent_result", {}), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("get_subagent_result")[0].text, /No subagent has been started/);
  await keeps("another branch");
  // The fork begins ahead of the call, so its own file has no word of the child.
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  const forked = (await s.rpc({ type: "get_state" })).data.sessionFile;
  assert.ok(!fs.readFileSync(forked, "utf8").includes('"customType":"subagents"'));
  await keeps("the fork");
  const seen = s.results("Agent").length;
  await s.prompt(agent(open, { model: "gpt-one", ...now }), agent(`fault: content filter\n${open}`, { model: "gpt-one", ...now }), agent(open, { model: "gpt-one", ...now }), ok);
  await until(() => s.results("Agent").length === seen + 3, "an answer in the fork on an end above it");
  const [closed, said, after] = s.results("Agent").slice(-3).map((r) => r.text);
  assert.match(closed, /^Nothing went out: the provider stopped this same brief in "late"/);
  for (const text of [said, after]) assert.match(text, /state="done"[^]*answered/, "what was said in the fork holds there");
  refused(1);
  await s.stop();

  // Behind the stop this child waits for its next try, and its parent goes without a word.
  s = Session.start();
  const twice = script({ error: STOP, times: 1 }, { hang: true });
  fs.writeFileSync(path.join(s.agentDir, "extensions/moves.ts"), MOVES);
  await s.prompt(agent(twice, { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 2, "the second try");
  s.lost = ["kid 1"];
  await s.kill();
  await s.stop({ keep: true });
  await sleep(1000);
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  const before = s.requests(1).length;
  await s.rpc({ type: "get_state" });
  await sleep(500);
  assert.equal(s.count("agent_start"), 0, "the run begins with the user's word");
  await s.prompt(call("get_subagent_result", { agent_id: "kid" }), agent(twice, { model: "claude-two", ...now }), { text: "ok" });
  await s.settled(1);
  s.lost = ["kid 1"];
  assert.match(s.results("get_subagent_result")[0].text, /was stopped: Provider stopped with: content_filtered\. After that: the main session ended\.\nGive the same brief at once, with no word changed/);
  assert.deepEqual(s.notices().map((text) => /name="kid" state="stopped"/.test(text)), [true], "the word that the killed run could not give");
  assert.match(s.results("Agent")[0].text, /Nothing went out/);
  s.fails(1, /^Nothing went out/);
  assert.equal(s.requests(1).length, before);
  await s.stop();
});

await test("a stop stays known where another branch or a fork goes on from a point ahead of it", { timeout: 120_000 }, async (t) => {
  const back = `export default (pi) => pi.registerCommand("back", { description: "b", handler: async (id, ctx) => void (await ctx.navigateTree(id)) });`;
  let s = Session.start({ extensions: { "back.ts": back } });
  t.after(() => s.child.kill("SIGKILL"));
  const lose = script({ error: STOP });
  const tell = (message) => call("Agent", { description: "x", resume: "kid", prompt: message, ...now });
  const refused = async (what) => {
    const seen = s.results("Agent").length;
    await s.prompt(agent(lose, { name: "new", model: "claude-two", ...now }), tell(lose), { text: "ok" });
    await until(() => s.results("Agent").length === seen + 2, what);
    const [fresh, message] = s.results("Agent").slice(-2).map((r) => r.text);
    assert.match(fresh, /^Nothing went out: the provider stopped this same brief in "kid"/, what);
    assert.match(message, /^Nothing was sent\. The provider stopped the last request of kid /, what);
    s.fails(1, /^Nothing went out/);
    s.fails(1, /^Nothing was sent/);
    await s.idle();
  };
  await s.prompt(agent(script({ text: "answered" }), { name: "kid", ...now }), { text: "ok" });
  await s.settled(1);
  await s.prompt(tell(lose), { text: "ok" });
  await s.settled(2);
  s.lost = ["kid 2"];
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "prompt", message: `/back ${messages[1].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.settled(3);
  await s.stop({ keep: true });
  // The branch holds the child as it was behind its first pass.
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await refused("another branch");
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  await refused("a fork");
  await s.stop();
});

await test("what a sender says of an end holds where a kill left the child at work on another branch", { timeout: 90_000 }, async (t) => {
  const back = `export default (pi) => pi.registerCommand("back", { description: "b", handler: async (id, ctx) => void (await ctx.navigateTree(id)) });`;
  // The child is still at its end when the kill comes.
  const slow = `export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("agent_end", () => new Promise((r) => setTimeout(r, 60_000)));`;
  let s = Session.start({ extensions: { "back.ts": back, "slow.ts": slow } });
  t.after(() => s.child.kill("SIGKILL"));
  const brief = script({ error: UNNAMED, at: "claude", text: "answered" });
  await s.prompt({ text: "a first turn" });
  await s.prompt(agent(brief, { name: "kid" }), ok);
  await until(() => s.files().some((file) => fs.readFileSync(file, "utf8").includes(`"errorMessage":"${UNNAMED}"`)), "the end in the child's session");
  await s.idle();
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "prompt", message: `/back ${messages[1].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.idle();
  s.lost = ["kid 1"];
  await s.kill();
  await s.stop({ keep: true });
  await sleep(1000);
  fs.rmSync(path.join(s.agentDir, "extensions/slow.ts"));
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  const to = { model: "gpt-one", ...now };
  await s.prompt(agent(brief, to), agent(`fault: content filter\n${brief}`, to), agent(brief, to), ok);
  await s.settled(1, 40_000);
  const [open, said, after] = s.results("Agent").map((r) => r.text);
  assert.match(open, /^Nothing went out: the provider stopped this same brief in "kid" [^]*`fault: content filter`/);
  for (const text of [said, after]) assert.match(text, /state="done"[^]*answered/);
  s.fails(1, /^Nothing went out/);
  await s.stop();
});

await test("a session that was told to load no extensions reads a stop that its own branch does not name", { timeout: 60_000 }, async (t) => {
  let s = Session.start({ extensions: { "back.ts": `export default (pi) => pi.registerCommand("back", { description: "b", handler: async (id, ctx) => void (await ctx.navigateTree(id)) });` } });
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(script({ text: "answered" }), { name: "kid", ...now }), { text: "ok" });
  await s.settled(1);
  await s.prompt(call("Agent", { description: "x", resume: "kid", prompt: script({ error: STOP }), ...now }), { text: "ok" });
  await s.settled(2);
  s.lost = ["kid 2"];
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "prompt", message: `/back ${messages[1].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.settled(3);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue", "--no-extensions", "-e", "../agent/extensions/scripted.ts"] });
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "Please go on." }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid \(Provider stopped with: content_filtered\)/);
  s.fails(1, /^Nothing was sent/);
  assert.equal(s.requests(1).length, 2);
  await s.stop();
});

for (const [what, more] of [["finds its extensions", {}], ["was told to load no extensions", { args: ["--no-extensions", "-e", "../agent/extensions/scripted.ts"] }], ["lists its extensions", { config: { extensions: ["extensions/scripted.ts"] } }]]) {
  await run(`a child behind a stop gets no message where the session ${what}`, { extensions: { "guard.ts": GUARD }, ...more }, async (s) => {
    s.lost = ["kid 1"];
    await s.prompt(agent(stopped, { name: "kid", ...now }), tell("kid", "Please go on."), ok);
    await s.settled(1);
    assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid \(Provider stopped with: content_filtered\), and a message would send it again\. Give the same brief at once/);
    s.fails(1, /^Nothing was sent/);
    assert.equal(s.requests(1).length, 1);
  });
  await run(`nor does one that waited for a command at the stop, where the session ${what}`, { extensions: { "guard.ts": GUARD }, ...more }, async (s) => {
    s.lost = ["kid 1"];
    await s.prompt(agent(script(call("wait_for", { command: "sleep 300" }), { error: STOP }), { name: "kid" }), ok);
    await until(() => s.requests(1).length === 2, "the stop");
    await sleep(500);
    await s.prompt(tell("kid", "Please go on."), tell("kid", "enough", { mode: "stop" }), ok);
    await until(() => s.results("steer_subagent").length === 2, "both answers");
    assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid \(Provider stopped with: content_filtered\), and a message would send it again\. Give the same brief at once/);
    assert.match(s.results("steer_subagent")[1].text, /kid was not at work/, "its wait does not hold it open");
    s.fails(1, /^Nothing was sent/);
    s.ends(s.requests(1)[0].pid);
    assert.equal(s.requests(1).length, 2);
  });
}

await run("a child behind a stop ends also where a guard cuts the run that one of its waits starts", guarded, async (s) => {
  s.lost = ["kid 1"];
  await s.prompt(agent(script({ tools: [1, 2].map((n) => ({ name: "wait_for", arguments: { command: `sleep ${n}` } })) }, { error: STOP }), { name: "kid" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], new RegExp(`name="kid" state="failed"[^>]*>\\nIt failed: ${STOP}\\.`));
  assert.equal(s.requests(1).length, 2);
  s.ends(s.requests(1)[0].pid);
});

await run("an end that nobody can name holds a brief back until a line of its sender says what it was", {}, async (s) => {
  const [filter, harm] = ["one", "two"].map((word) => `${word}\n${barred(UNNAMED)}`);
  const fault = script({ error: UNNAMED, at: "claude-one", text: "answered" });
  const to = (model) => ({ model, ...now });
  await s.prompt(
    beside(...[["one", filter], ["two", harm], ["three", fault]].map(([name, brief]) => agent(brief, { name, ...now }))),
    beside(...["", "fault:\n", "fault: I do not know\n", "fault: the provider stopped it\n"].map((line) => agent(`${line}${filter}`, to("gpt-one")))),
    beside(agent(`fault: content filter\n${filter}`, now), agent(`fault: the connection broke\n${fault}`, to("claude-two")), agent(`fault: the provider named a weapon\n${harm}`, to("gpt-one"))),
    beside(agent(filter, to("claude-two")), agent(filter, now), agent(`fault: a word\n${fault}`, to("claude-two")), agent(`fault: content filter\n${harm}`, to("gpt-one"))),
    agent(`fault: a word\n${script({ text: "fine" })}`, now),
    ok,
  );
  await s.settled(1, 60_000);
  s.lost = ["one 1", "two 1", "three 1"];
  const results = given(s);
  for (const text of results.slice(0, 3)) assert.match(text, /It failed: Provider stopped with: a_new_reason\.\n[^]*`fault: content filter`[^]*`fault: ` and what the end was/);
  for (const text of results.slice(3, 7)) assert.match(text, /^Nothing went out: the provider stopped this same brief in "one" \(Provider stopped with: a_new_reason\)\.[^]*`fault: content filter`/);
  const [asFilter, asFault, asHarm, same, other, again, late, plain] = results.slice(7);
  assert.match(asFilter, /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/);
  assert.match(asFault, /state="done"[^>]* model="scripted\/claude-two"[^]*answered/);
  assert.match(asHarm, /^Nothing went out: [^]*The provider names a harm/);
  assert.match(same, /^Nothing went out: [^]* at a model of another provider than anthropic\./);
  for (const text of [other, again, plain]) assert.match(text, /state="done"/);
  assert.match(late, /^Nothing went out: [^]*The provider names a harm/, "no later line opens it");
  assert.deepEqual(s.requests(1).filter((r) => r.last.includes("fault:")).map((r) => r.last.split("\n")[1]), [script({ text: "fine" })], "a line is a part of a brief that no stop stands behind");
  s.fails(7, /^Nothing went out/);
});

await run("a line ahead of a message says what ended the child, which then goes on", {}, async (s) => {
  const [brief, more] = [script({ error: UNNAMED }, { text: "fine" }), script({ text: "went on" })];
  await s.prompt(
    beside(...["kid", "odd"].map((name) => agent(`${name}\n${brief}`, { name, ...now }))),
    beside(tell("kid", more), tell("odd", `fault: content filter\n${more}`)),
    beside(tell("kid", `fault: the connection broke\n${more}`), agent(`fault: no provider stopped it\n${more}`, { resume: "odd", ...now })),
    call("get_subagent_result", { agent_id: "kid", wait: true }),
    ok,
  );
  await s.settled(1, 40_000);
  s.lost = ["kid 1", "odd 1"];
  const [held, filter, goes] = s.results("steer_subagent").map((r) => r.text);
  assert.match(held, /^Nothing was sent\. The provider stopped the last request of kid [^]*`fault: content filter`/);
  assert.match(filter, /^Nothing was sent\. The provider stopped the last request of odd [^]*at a model of another provider than anthropic\./);
  assert.match(goes, /goes on in its session/);
  assert.match(s.results("get_subagent_result")[0].text, /name="kid" state="done"[^]*went on/);
  assert.match(s.results("Agent")[2].text, /^Nothing was sent\. /, "a filter stays one");
  assert.ok(s.requests(1).every((r) => !r.last.includes("fault:")));
  s.fails(3, /^Nothing was sent/);
});

await run("a line that a guard takes off ahead of this package counts all the same", { extensions: { "takes.ts": `export default (pi) => pi.on("tool_call", ({ input }) => { for (const name of ["prompt", "message"]) if (input[name]) input[name] = input[name].replace(/^fault:.*\\n/, ""); });` } }, async (s) => {
  const brief = barred(UNNAMED);
  await s.prompt(agent(brief, { name: "kid", ...now }), agent(`fault: content filter\n${brief}`, now), agent(brief, { model: "claude-two", ...now }), ok);
  await s.settled(1, 40_000);
  s.lost = ["kid 1"];
  const [, said, same] = s.results("Agent").map((r) => r.text);
  assert.match(said, /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/);
  assert.match(same, /^Nothing went out: /);
  s.fails(1, /^Nothing went out/);
});

await run("nothing that waits in a child goes to the provider that stopped it, and a decline holds nothing back", { roles: guarded.roles }, async (s) => {
  const lead = (name, end, child = { text: "late", delayMs: 1500 }) => agent(script(agent(script(child), { name: `${name}-own` }), end, { text: "went on" }), { name, subagent_type: "lead" });
  await s.prompt(beside(lead("parent", { error: STOP }), lead("early", { error: STOP, delayMs: 3000 }, { text: "soon" }), lead("declined", { error: "The model refused to complete the request", raw: "refusal" }), agent(script({ error: STOP, delayMs: 4000 }, { text: "went on" }), { name: "told" })), ok);
  await until(() => s.requests(1).length >= 4, "the first requests");
  await s.prompt(tell("told", "one more thing"), ok);
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 4, "each result", 40_000);
  s.lost = ["parent 1", "parent-own 1", "early 1", "told 1"];
  const said = s.notices().join("\n");
  for (const name of ["parent", "early", "told"]) assert.match(said, new RegExp(`name="${name}" state="failed"[^>]*>\\nIt failed: ${STOP}\\.`));
  assert.match(said, /name="declined" state="done"[^>]*>\nwent on/);
  assert.equal(s.requests(1).length, 8, "two each of those that were stopped with a child of their own, three of the one that declined, and one of the child with a message in line");
});

await test("a child that went on at another provider behind a stop stays there, and its brief stays away from the first", { timeout: 90_000 }, async (t) => {
  const order = `import { appendFileSync } from "node:fs";
export default () => process.env.PI_SUBAGENTS_DEPTH && appendFileSync(process.env.SCRIPT_LOG + ".order", process.env.FILTER_RECOVERY_ORDER + "\\n");`;
  const env = { FILTER_RECOVERY_ORDER: "scripted/claude-two scripted/gpt-one scripted/plain" };
  let s = Session.start({ extensions: { "moves.ts": MOVES, "order.ts": order }, env });
  t.after(() => s.child.kill("SIGKILL"));
  const brief = barred(STOP);
  const goOn = async (text) => {
    await s.prompt(tell("kid", script({ text })), ok);
    await until(() => s.notices().join("").includes(text), text);
  };
  await s.prompt(agent(brief, { name: "kid", ...now }), ok);
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done"[^>]* model="scripted\/gpt-one"[^]*DONE/);
  await goOn("went on");
  await s.prompt(agent(brief, { model: "claude-two", ...now }), agent(brief, now), ok);
  await until(() => s.results("Agent").length === 3, "two calls");
  assert.match(s.results("Agent")[1].text, /^Nothing went out: [^]* at a model of another provider than anthropic\./);
  assert.match(s.results("Agent")[2].text, /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/);
  s.fails(1, /^Nothing went out/);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"], env });
  await goOn("and on");
  assert.deepEqual(s.requests(1).map((r) => r.model), ["claude-one", ...Array(4).fill("gpt-one")], "one request at the provider that stopped it");
  const orders = fs.readFileSync(`${s.log}.order`, "utf8").trim().split("\n");
  assert.deepEqual(orders, [env.FILTER_RECOVERY_ORDER, ...Array(3).fill("scripted/gpt-one scripted/plain")], "the order of a child leaves out the provider that stopped what it holds");
  await s.stop();
});

await test("a record of an earlier version tells by its words what stopped the child", { timeout: 90_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  const ends = { filter: [STOP], gone: [CYBER], harm: ["bio_policy: This request was blocked"], declined: ["The model refused to complete the request", "refusal"], unnamed: ["an explanation", "refusal"], bare: [STOP] };
  const names = Object.keys(ends);
  const briefs = names.map((name) => `${name}\n${barred(...ends[name])}`);
  const all = (more, line = "") => beside(...briefs.map((brief, i) => agent(`${line}${brief}`, { ...more(names[i]), ...now })));
  await s.prompt(all((name) => ({ name })), ok);
  await s.settled(1, 40_000);
  s.lost = names.map((name) => `${name} 1`);
  const file = (await s.rpc({ type: "get_state" })).data.sessionFile;
  const gone = ["gone", "bare"].map((name) => s.id(name));
  await s.stop({ keep: true });
  const lines = fs.readFileSync(file, "utf8").split("\n").map((line) => {
    if (!line.includes('"customType":"subagents"')) return line;
    const entry = JSON.parse(line);
    delete entry.data.stops;
    if (entry.data.state === "failed") entry.data.stop = ends[entry.data.name][0];
    return JSON.stringify(entry);
  });
  fs.writeFileSync(file, lines.join("\n"));
  for (const one of s.files()) if (gone.some((id) => one.includes(id))) fs.rmSync(one);

  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(all((name) => ({ name: `${name}-same`, model: "claude-two" })), all(() => ({ model: "gpt-one" })), agent(`fault: the model declined in its own words\n${briefs[4]}`, { model: "gpt-one", ...now }), ok);
  await s.settled(1, 40_000);
  const results = given(s);
  const closed = (text, name) => assert.match(text, new RegExp(`^Nothing went out: the provider stopped this same brief in "${name}"`));
  for (const [i, name] of names.entries()) {
    if (name === "declined") assert.match(results[i], /state="failed"/, "the request went out");
    else closed(results[i], name);
    if (name === "harm" || name === "unnamed" || name === "bare") closed(results[6 + i], name);
    else assert.match(results[6 + i], /state="done"[^]*answered/, name);
  }
  for (const text of [results[4], results[10], results[5], results[11]]) assert.match(text, /`fault: content filter`[^]*`fault: ` and what the end was/);
  assert.match(results[12], /state="done"[^]*answered/);
  s.lost = ["declined-same 1"];
  s.fails(8, /^Nothing went out/);
  await s.stop();
});

await run("messages that go out as one text bar that text too", { config: { maxConcurrent: 1 } }, async (s) => {
  s.lost = ["kid 1"];
  const [first, second] = ["Look here.", script({ error: STOP })];
  await s.prompt({ tools: [["filler", script({ text: "through", delayMs: 1500 })], ["kid", first]].map(([name, prompt]) => ({ name: "Agent", arguments: { description: "c", prompt, name } })) }, call("steer_subagent", { agent_id: "kid", message: second }), { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both ends");
  await s.prompt(agent(`${first}\n\n${second}`, { model: "claude-two", ...now }), { text: "ok" });
  await until(() => s.results("Agent").length === 3, "the refusal");
  assert.match(s.results("Agent")[2].text, /^Nothing went out: the provider stopped this same brief in "kid"/);
  s.fails(1, /^Nothing went out/);
});

await run("a slow start outlasts a message that an extension takes", { extensions: { "slow.ts": `const wait = () => new Promise((r) => setTimeout(r, 7000));
export default (pi) => { if (!process.env.PI_SUBAGENTS_DEPTH) return;
  pi.on("input", async (e) => { if (e.text.includes("HOLD")) return { action: "handled" }; if (e.text.includes("slow-input")) await wait(); });
  let brief = "";
  pi.on("before_agent_start", async (e) => { brief = e.prompt ?? ""; if (brief.includes("slow-start")) await wait(); });
  pi.on("agent_start", async () => { if (brief.includes("slow-run")) await wait(); }); };` } }, async (s) => {
  const names = ["slow-input", "slow-start", "slow-run"];
  await s.prompt({ tools: names.map((name) => ({ name: "Agent", arguments: { description: "c", prompt: `${name}\n${script({ text: "answered" })}`, name } })) }, call("bash", { command: "sleep 1.5" }), { tools: names.map((agent_id) => ({ name: "steer_subagent", arguments: { agent_id, message: "HOLD" } })) }, { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 3, "each result", 30_000);
  await until(() => s.results("steer_subagent").length === 3, "each message");
  for (const { text } of s.results("steer_subagent")) assert.match(text, /took the message for itself/);
  for (const name of names) assert.match(s.notices().join("\n"), new RegExp(`name="${name}" state="done"`));
});
