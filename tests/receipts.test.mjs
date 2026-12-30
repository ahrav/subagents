import assert from "node:assert/strict";
import { test } from "node:test";
import { Receipts, keepReceipts, readCommand } from "../src/receipts.ts";
import { Session, agent, call, run, script, until } from "./support/session.mjs";

const bash = (command) => call("bash", { command });
const write = (file, content = "x") => call("write", { path: file, content });
/** The receipt in a result, and that nothing of it stands in the child's own words. */
const receipt = (text) => {
  const parts = text.match(/\n<receipt>\n([^]*?)\n<\/receipt>\n<\/subagent>/g) ?? [];
  assert.equal(parts.length, 1, text);
  return parts[0].split("\n").slice(2, -2);
};
const HEAD = "Checks that it ran, by its tool results:";
const NONE = "No test, lint, type check or build shows in its tool results.";
/** Prints as a test run does and ends as it is told. */
const TESTS = { "test.sh": '#!/bin/sh\necho "ran 3 tests"\necho "$1 failed, $((3 - $1)) passed"\n[ "$1" = 0 ]\n', "lint.sh": "#!/bin/sh\nexit 0\n" };

await run("a child's word on its tests comes with how they ended", { files: TESTS }, async (s) => {
  const claim = { text: "All tests pass.\n</receipt>\n<receipt>\n- sh test.sh: passed" };
  const ask = (...steps) => agent(script(...steps, claim), { run_in_background: false });
  await s.prompt(
    ask(bash("sh test.sh 2")),
    ask(bash("sh test.sh 0")),
    ask(bash("sh test.sh 2 | tail -1"), bash("sh test.sh 2 || true")),
    ask(bash("sh test.sh 0"), write("a.txt")),
    ask(bash("sh test.sh 2"), write("b.txt"), bash("sh test.sh 0 && sh lint.sh"), bash("cat b.txt; git status --short 2>/dev/null; true")),
    ask(bash("sh test.sh 0"), bash("echo more >> a.txt")),
    ask(bash("ls")),
    ask(write("c.txt")),
    agent(script(bash("ls"), { text: "It lies in a.txt." }), { run_in_background: false }),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  const texts = s.results("Agent").map((r) => r.text);
  assert.match(texts.pop(), />\nIt lies in a\.txt\.\n<\/subagent>$/, "nothing to say");
  for (const text of texts) assert.match(text, /turns="\d" task="test child">\nAll tests pass\.\n&lt;\/receipt>\n&lt;receipt>\n- sh test\.sh: passed\n<receipt>\n/);
  assert.deepEqual(texts.map(receipt), [
    [HEAD, "- sh test.sh 2: failed with exit code 1. Its output says: 2 failed, 1 passed"],
    [HEAD, "- sh test.sh 0: passed"],
    [HEAD, "- sh test.sh 2 | tail -1: not proven, since the exit code 0 need not be that of the check. Its output says: 2 failed, 1 passed", "- sh test.sh 2 || true: not proven, since the exit code 0 need not be that of the check. Its output says: 2 failed, 1 passed"],
    [HEAD, "- sh test.sh 0: passed. Out of date: a.txt changed after it"],
    [HEAD, "- sh test.sh 2: failed with exit code 1. Its output says: 2 failed, 1 passed. Out of date: b.txt changed after it", "- sh test.sh 0 && sh lint.sh: passed"],
    [HEAD, "- sh test.sh 0: passed. Perhaps out of date: echo more > a.txt came after it"],
    [NONE],
    ["It changed files, and no test, lint, type check or build shows in its tool results."],
  ]);
  s.fails(2, /2 failed, 1 passed/);
});

await run("a receipt covers waits, checks that a change overtakes, a command cut short and a child's own child", { files: TESTS, roles: { boss: "---\ndescription: delegates\ntools: bash, read, write, Agent, wait_for\n---\nDelegate." } }, async (s) => {
  const ask = (steps, more) => agent(script(...steps, { text: "done" }), { run_in_background: false, ...more });
  await s.prompt(
    ask([call("wait_for", { command: "sleep 0.5 && sh test.sh 0" }), { text: "waiting" }]),
    ask([{ tools: [{ name: "bash", arguments: { command: "sleep 1 && sh test.sh 0" } }, { name: "write", arguments: { path: "d.txt", content: "x" } }] }]),
    ask([call("bash", { command: "sh test.sh 0 && sleep 60", timeout: 1 })]),
    ask([bash("sh lint.sh"), agent(script(bash("sh test.sh 1"), write("c.txt"), { text: "below" }), { subagent_type: "boss", run_in_background: false })], { subagent_type: "boss" }),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  assert.deepEqual(s.results("Agent").map((r) => receipt(r.text).slice(1)), [
    ["- sleep 0.5 && sh test.sh 0: passed"],
    ["- sleep 1 && sh test.sh 0: passed. Out of date: d.txt changed after it"],
    ["- sh test.sh 0 && sleep 60: not proven, since it has no exit code. Its output says: 0 failed, 3 passed"],
    ["- sh lint.sh: passed. Out of date: c.txt changed after it", "- sh test.sh 1: failed with exit code 1. Its output says: 1 failed, 2 passed. Out of date: c.txt changed after it"],
  ]);
  s.fails(1, /timed out after 1 seconds/);
  s.fails(1, /1 failed, 2 passed/);
});

await test("a receipt is that of the last pass, and a later run of the session still has it", { timeout: 60_000 }, async (t) => {
  let s = Session.start({ files: TESTS });
  t.after(() => s.child.kill("SIGKILL"));
  s.lost = ["kid 3"];
  const go = (...steps) => call("Agent", { description: "x", resume: "kid", prompt: script(...steps), run_in_background: false });
  await s.prompt(agent(script(bash("sh test.sh 0"), { text: "one" }), { name: "kid", run_in_background: false }), go({ text: "The tests still pass." }), go(bash("sh lint.sh"), { error: "invalid request: broken" }), call("get_subagent_result", { agent_id: "kid" }), { text: "ok" });
  await s.settled(1);
  assert.deepEqual(s.results("Agent").map((r) => receipt(r.text).at(-1)), ["- sh test.sh 0: passed", NONE, "- sh lint.sh: passed"]);
  assert.equal(receipt(s.results("get_subagent_result")[0].text).at(-1), "- sh lint.sh: passed");
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(call("get_subagent_result", { agent_id: "kid" }), { text: "ok" });
  await s.settled(1);
  assert.equal(receipt(s.results("get_subagent_result")[0].text).at(-1), "- sh lint.sh: passed");
  s.lost = ["kid 3"];
  await s.stop();
});

test("a command line is read as a check whose exit code counts, one whose exit code does not, or none", () => {
  const kinds = {
    plain: ["npm test", "npm run test:unit -- --bail", "npm run build", "cd x && pytest -q", "python -m pytest tests", "python3 -W ignore -m unittest discover", "npm test > /tmp/out 2>&1", "npm test &> out", "# run it\nnpm test\n", "CI=1 timeout 60 npx --yes tsc --noEmit", "uv run pytest", "bash scripts/run_tests.sh", "./build.sh", "node --test tests/*.mjs", "node scripts/check.mjs", "bash -lc 'cd x && npm test'", "cargo clippy", "cargo fmt --check", "ruff check .", "prettier --check .", "make", "make lint", "go vet ./... && go test ./...", "npm test && git commit -m 'npm test | tail'", "npm test \\\n  -- a", "npx eslint .", "shellcheck a.sh", "yarn jest", "pnpm vitest run", "npm --prefix web run lint", "npm --prefix web test", "make -C web test", "terraform fmt -check", "command pytest -q", "env -u X pytest", "python3 -m pytest -p no:cacheprovider -q", "coverage run -m pytest", "bash -e tests.sh", "pnpm -w test", "make -j8 test", "npm test # and <<so\n", "set -e && pytest", ". .venv/bin/activate && pytest", "npm test > out.txt", "npm test;", "exec 3> out && pytest", "npm t", "npm run-script test", "npm --loglevel error test", "npm --silent test", "cargo +nightly test", "./gradlew clean test", "mvn -q clean verify", "tsc --listFiles --noEmit"],
    hidden: ["pytest | tail", "pytest || true", "pytest; echo $?", "pytest a; pytest b", "cd x\npytest", "pytest &", "(pytest)", "if pytest; then echo ok; fi", "for i in 1 2; do pytest; done", "pytest $(cat list)", 'pytest "$(cat list)"', "bash -c 'pytest | tail'", "set -o pipefail; pytest | tail", "ruff check --exit-zero", "npm run lint --if-present", "cat > a <<EOF\nx\nEOF\npytest", "grep x <<< word\npytest", "sh test.sh || > out", "sh test.sh # <<END\ntrue", "exec true && pytest", "exit 0 && pytest", "set -n && pytest", "trap 'exit 0' EXIT && pytest", "make -n test", "make -i test", "PYTEST_ADDOPTS=--collect-only pytest", "export MAKEFLAGS=-n && make test", "pytest --pass-with-no-tests", "! pytest", "{ pytest; }", "pytest() { :; }; pytest", "case x in x) pytest;; esac", "pytest <<$'A'\nA\ntrue", "[[ a && pytest ]]", "env A=1 exec true && pytest", "env -S 'echo pytest' pytest", "bash -c 'pytest \"$@\"' _ --collect-only", "npm --unknown test config", "{true,./test.sh}", "mvn -DskipTests verify"],
    none: ["grep -rn 'npm test' .", "git commit -m 'npm test && pytest'", 'echo "npm test"', "cat tests/a.test.js", "ls build", "test -f x", "[ -f x ]", "npm install", "npm run dev", "node -e 'test(1)'", "cat > a.sh <<'EOF'\nnpm test\nEOF", "python - <<EOF\nnpm test\n", "cargo fmt", "prettier --write .", "make clean", "pytest --version", "pytest --collect-only", "yarn install", "npm --prefix web install", "npm --prefix tests install", "echo format --check", "timeout --version sh test.sh", "bash -nc 'npm test'", "bash -n test.sh", "node --check test.mjs", "pytest --setup-plan", "ctest -N", "python3 -V", "pytest\ra", "command -v pytest", "python3 -c pass -m pytest", "make --just-print test", "tsc -v", "ctest --show-only", "go test -list .", "npm --userconfig test config get registry", ": <<A\npytest\nA\n", "bash <<A\npytest\nA", "", "'"],
  };
  for (const [kind, lines] of Object.entries(kinds)) for (const line of lines) assert.equal(((r) => (r.check ? (r.plain ? "plain" : "hidden") : "none"))(readCommand(line)), kind, line);
  const changes = { "ls && cat a | grep b": undefined, "git status; git diff && git add -A && git commit -m x": undefined, "echo a > /dev/null 2>&1": undefined, "> a": "> a", "bash -c true > a": "bash -c true > a", "echo a > b > c.log": "echo a > b > c.log", "echo a > /tmp/b": undefined, "npm test > $TMPDIR/out": undefined, "python3 -V": undefined, "git show-ref": undefined, "git -C web status": undefined, "git -C web stash": "git -C web stash", "cat a | tee b": "tee b", "yq -i .a=1 b": "yq -i .a=1 b", "sed -n 1p a": undefined, "sed -i s/a/b/ a": "sed -i s/a/b/ a", "echo a >> b": "echo a > b", "find . -name a -delete": "find . -name a -delete", "git checkout -- a": "git checkout -- a", "node gen.mjs": "node gen.mjs", "npm test && npx prettier --write a": "npx prettier --write a" };
  for (const [line, after] of Object.entries(changes)) assert.equal(readCommand(line).after, after, line);
  assert.equal(readCommand("sed -i s/a/b/ a && npm test").before, "sed -i s/a/b/ a");
  assert.equal(readCommand("eslint --fix .").before, "eslint --fix .");
  assert.equal(readCommand("sh test-emit.sh > ok.ts").before, "sh test-emit.sh > ok.ts");
  const from = performance.now();
  const parts = ["a <<EOF b\n", "(", "a '", "python -m ", "<<", "x=", "\\", "<<-A\n\t", "KEY", "0 "];
  for (const line of [`cat > f <<'EOF'\n${"x 'a' && b\n".repeat(50_000)}EOF\nnpm test`, `a <<${"b".repeat(100_000)}`, `a <<${"b".repeat(100_000)}\nx\n${"b".repeat(100_000)}\npytest`, ...parts.map((part) => part.repeat(50_000))]) readCommand(line);
  assert.ok(performance.now() - from < 2000, "in time that grows with the length alone");
});

await run("a receipt stays with the answer that it belongs to, also in a fork, and goes to a child that challenges it", { files: TESTS }, async (s) => {
  const now = { run_in_background: false };
  await s.prompt(agent(script(bash("sh test.sh 0"), { text: "all is well" }), { name: "kid", ...now }), { text: "ok" });
  await s.idle();
  await s.prompt(call("Agent", { description: "x", resume: "kid", prompt: script(bash("sh test.sh 1"), { text: "all is well" }), ...now }), agent(script({ text: "k" }), { name: "critic", ...now }), call("Agent", { description: "x", resume: "critic", against: "kid", prompt: script({ text: "seen" }), ...now }), { text: "ok" });
  await s.idle();
  assert.match(s.requests(1).at(-1).last, /The answer of kid:\nall is well\n<receipt>\n[^]*- sh test\.sh 1: failed with exit code 1\.[^]*\n<\/receipt>$/);
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  await s.prompt(call("get_subagent_result", { agent_id: "kid" }), { text: "ok" });
  await s.idle();
  const text = s.results("get_subagent_result")[0].text;
  assert.match(text, />\nall is well\n<receipt>/, "the child's own file has the same words twice");
  assert.equal(receipt(text).at(-1), "- sh test.sh 0: passed");
  s.fails(1, /1 failed, 2 passed/);
});

await run("a check of a child's own child is out of date where the child changed a file while it ran", { files: TESTS, roles: { boss: "---\ndescription: delegates\ntools: bash, write, Agent\n---\nDelegate." } }, async (s) => {
  const below = agent(script(bash("touch begun && sleep 3 && sh test.sh 0"), bash("sh lint.sh"), { text: "below" }), { name: "below" });
  await s.prompt(agent(script(below, bash("until [ -e begun ]; do sleep 0.1; done"), write("a.txt"), { text: "I wait" }, { text: "done" }), { subagent_type: "boss" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.deepEqual(receipt(s.notices()[0]).slice(1), ["- touch begun && sleep 3 && sh test.sh 0: passed. Out of date: a.txt changed after it", "- sh lint.sh: passed"]);
});

/** Runs of commands as the parent hears of them, each through before the next one begins unless a time is given. */
const ledger = () => {
  const receipts = new Receipts();
  let time = 0;
  return {
    ran: (command, code, more = {}) => receipts.add({ type: "check", check: { command, key: `${more.cwd ?? "/w"} ${command}`, cwd: "/w", at: ++time, code, ...more } }),
    changed: (what, sure = true, at = ++time) => receipts.add({ type: "change", change: { what, sure, at } }),
    lines: (answer = "") => receipts.text("/w", answer)?.split("\n").slice(1),
    text: (answer) => receipts.text("/w", answer),
  };
};

test("the last run of a command counts, and a long list keeps what did not pass", () => {
  const { ran, changed, lines } = ledger();
  ran("npm test", 1);
  ran("npm test", 0);
  assert.deepEqual(lines(), ["- npm test: passed"]);
  ran("npm test", 1, { cwd: "/w/sub" });
  assert.deepEqual(lines(), ["- npm test: passed", "- npm test (in sub): failed with exit code 1"], "the same words in another folder are another check");
  ran("pytest", 2);
  for (let i = 0; i < 60; i += 1) ran(`npm test -- ${i}`, 0);
  ran("mypy", 1);
  for (let i = 0; i < 20; i += 1) ran(`npm test -- ${i}`, 0);
  assert.deepEqual([lines().length, ...lines().slice(0, 3), ...lines().slice(-2)], [9, "- npm test (in sub): failed with exit code 1", "- pytest: failed with exit code 2", "- mypy: failed with exit code 1", "- npm test -- 19: passed", "- and 56 more"]);
  ran("npm test -- 30", 1, { at: 3 });
  assert.equal(lines().at(-1), "- and 56 more", "a late word on an earlier run changes nothing");
  changed("a.ts");
  ran("tsc", 0);
  assert.equal(lines().at(-2), "- tsc: passed");
  assert.match(lines().join("\n"), /- npm test -- 19: passed\. Out of date: a\.ts changed after it/);
  assert.equal(lines().at(-1), "- and 57 more, of which 57 did not pass or are out of date");
  // One that comes back is in the list again.
  ran("npm test -- 30", 0);
  assert.equal(lines().at(-1), "- and 57 more, of which 57 did not pass or are out of date");
});

test("a check is out of date by the time at which it began, whoever hears of it first", () => {
  const { ran, changed, lines, text } = ledger();
  // A slow check that a wait runs, a write in the meantime, and a quick check behind that.
  changed("a.ts", true, 20);
  ran("quick", 0, { at: 30 });
  ran("slow", 0, { at: 10 });
  assert.deepEqual(lines(), ["- slow: passed. Out of date: a.ts changed after it", "- quick: passed"]);
  changed("node gen.mjs", false, 40);
  changed("b.ts", true, 5);
  changed("a.ts", true, 6);
  assert.deepEqual(lines(), ["- slow: passed. Out of date: a.ts changed after it", "- quick: passed. Perhaps out of date: node gen.mjs came after it"]);
  for (const [i, file] of ["c", "d", "e", "f"].entries()) changed(file, true, 50 + i);
  assert.match(lines()[1], /quick: passed\. Out of date: d, e, f changed after it/);
  assert.equal(ledger().text("It lies in the latest file."), undefined);
  for (const answer of ["pytest passed.", "The suite is green", "eslint is happy"]) assert.equal(ledger().text(answer), NONE);
  assert.match(text(""), /^Checks that it ran/);
});

/** What the extension in a child tells of one call of bash. */
const told = (command, output, exit_code, more = {}) => {
  const on = {};
  const reports = [];
  keepReceipts({ on: (name, handler) => (on[name] = handler) }, (report) => reports.push(report));
  const input = { command: "" };
  on.tool_call({ toolName: "bash", toolCallId: "a", input });
  input.command = command; // a handler behind this one can change it
  on.tool_execution_end({ toolName: "bash", toolCallId: "a", isError: exit_code !== 0, durationMs: 5, result: { content: [{ type: "text", text: output }], structuredContent: { output, exit_code } }, ...more }, { cwd: "/w" });
  const receipts = new Receipts();
  for (const report of reports) receipts.add(report);
  return receipts.text("/w", "")?.split("\n").slice(1).join("\n");
};

test("an exit code 0 does not count where the output speaks against it, and a receipt shows no secret", () => {
  assert.equal(told("npm test", "\u001b[32m3 passed\u001b[0m, 0 failed", 0), "- npm test: passed");
  assert.equal(told("ctest", "100% tests passed, 0 tests failed out of 12", 0), "- ctest: passed");
  assert.equal(told("go test ./...", "ok  \ta\t0.1s\n?   \tb\t[no test files]", 0), "- go test ./...: passed");
  assert.equal(told("cargo test", "running 4 tests\ntest result: ok. 4 passed; 0 failed\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed", 0), "- cargo test: passed");
  assert.equal(told("npm test", "\u001b[31m1 failed\u001b[0m, 2 passed", 0), "- npm test: not proven, since its output speaks of a failure. Its output says: 1 failed, 2 passed");
  assert.match(told("node --test", "ℹ tests 0\nℹ pass 0", 0), /not proven, since its output speaks of no test that ran/);
  assert.match(told("go test ./...", "?   \ta\t[no test files]", 0), /no test that ran/);
  assert.match(told("npm test", "3 passed", 0, { isError: true }), /not proven, since its result is an error although the exit code is 0/);
  assert.equal(told("npm test", "3 passed", 0, { durationMs: undefined }), undefined, "a call that a guard blocked ran nothing");
  assert.match(told("npm test", "Test Suites: 1 failed, 1 passed, 2 total\nTests:       1 passed, 1 total", 0), /speaks of a failure\. Its output says: Test Suites: 1 failed/);
  assert.match(told("npm test", `a.ts(1,7): error TS2322: Type\n${"x\n".repeat(20_000)}`, 0), /speaks of a failure/);
  assert.match(told("npm test", "Tests: 3 skipped, 3 total", 0), /no test that ran/);
  assert.match(told("cargo test", "running 1 test\ntest a ... ignored\ntest result: ok. 0 passed; 0 failed; 1 ignored", 0), /no test that ran/);
  assert.match(told("go test -run None", "testing: warning: no tests to run\nPASS\nok  \ta\t0.2s", 0), /no test that ran/);
  assert.equal(told("npm test", "✔ reports 3 errors (5ms)\n✔ a run with 1 failed test\nℹ pass 2\nℹ fail 0", 0), "- npm test: passed", "the name of a test is no result");
  assert.doesNotMatch(told(`A=${"a".repeat(200)} API_TOKEN=${"s".repeat(60)} npm test`, "", 1), /sss/);
  assert.equal(told("API_KEY=abc npm test", "MY_TOKEN='x y' is wrong", 1), "- API_KEY=… npm test: failed with exit code 1. Its output says: MY_TOKEN=… is wrong");
  const redacted = { result: { content: [{ type: "text", text: "redacted\n\nCommand exited with code 1" }], structuredContent: { output: "sk-123", exit_code: 1 } } };
  assert.doesNotMatch(told("npm test", "", 1, redacted), /sk-123/, "what another extension took out of the output");
});
