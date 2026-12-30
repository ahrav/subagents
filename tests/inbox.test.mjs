import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Inbox } from "../src/inbox.ts";
import { Waits } from "../src/waits.ts";

test("an inbox takes over what waits for the session, and leaves a word on a child that ends with the former version", () => {
  const former = new Inbox();
  former.add({ id: "kid", render: () => "the result" });
  former.add({ id: "other", urgent: true, render: () => "a question of a child at work" });
  former.hold();
  const inbox = new Inbox();
  inbox.inherit(former);
  assert.equal(inbox.session, "held");
  inbox.userSpoke();
  assert.equal(inbox.take()?.content, "the result");
});

test("two waits with the same id, one from each side of a reload, both leave their word", async () => {
  const inbox = new Inbox();
  const never = { executeTool: () => new Promise(() => {}) };
  for (const label of ["former", "later"]) {
    const waits = new Waits(inbox, () => "", () => {});
    assert.equal(waits.start({ command: "true", label }, never), "wait-1");
    waits.close("the extensions were reloaded");
    await sleep(2);
  }
  assert.match(inbox.take()?.content ?? "", /label="former"[^]*label="later"/);
});
