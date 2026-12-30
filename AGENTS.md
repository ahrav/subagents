# AGENTS.md

subagents is a pi package in TypeScript for Node 22.19 and later. It gives a pi session subagents. Each subagent is
a `pi --mode rpc` process of its own. `docs/design.md` lists the parts, the rules the code keeps, and the plan.

- Preserve concurrent user edits. Work beside changes you did not make.
- Node runs the sources by type stripping, so use erasable syntax only.
- After a code change run `npm test` and `npm run typecheck`, and fix each failure before you report the change done.
- The evals and benchmarks lie on the branch `evals`: `git worktree add ../subagents-evals origin/evals`, merge your change
  there, then `npm ci`.
- After a change to a tool description, a parameter, or a file in `agents/`, run `npm run eval` there. It calls real models
  and costs money, so tell the user before you run it for them.
- After a change to `transcript.ts`, `reader.ts`, `steps.ts` or `screen.ts`, run `npm run bench:ui` there and look at the screen
  in a terminal at 140, 80 and 40 columns.
- After a change to `process.ts`, `pass.ts`, `manager.ts` or `inbox.ts`, run `npm run bench` there and compare with the table
  in `docs/performance.md`.
- A test that starts pi goes through `tests/support/session.mjs`. That harness removes every credential, so a test runs
  on the scripted provider alone.
- Each rule in `docs/design.md` has a test. A new rule comes with one.
- This repository is public. Keep host names, account numbers, internal URLs and the contents of private sessions out.
- Rewrite or delete a comment the lint rejects. `git config --local core.hooksPath .githooks` turns the check on.

## Writing

Use plain, direct language. Lead with the claim or the action. State what the code does and the invariant it keeps.
Comments explain invariants, ordering and failure modes that names do not show.
