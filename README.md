# subagents

Subagents for [pi](https://pi.dev). A session hands a brief to a child, goes on working, and gets the child's answer as a
message. Each child is a pi process of its own with a saved session.

This is an early version. The core works and is tested; `docs/design.md` lists what is planned.

## Install

```sh
pi install git:github.com/ahrav/subagents
```

Remove other packages that register a tool named `Agent` first.

## Tools

| Tool | Use |
|---|---|
| `Agent` | Start a child on a brief. It runs in the background unless `run_in_background` is false. Several calls in one message run side by side |
| `steer_subagent` | Send a child a message. A running child reads it at its next step. A finished child goes on in its session. `mode: now` cuts the current step short, and `mode: stop` ends the child |
| `get_subagent_result` | See what a child is doing or read its result again. Without a name it lists all |
| `wait_for` | Run a shell command without a model and wake up when it ends, succeeds, or changes its output |

The four tools add about 4,100 characters to a session's tool text.

## Roles

| Role | For | Models, in order | Effort |
|---|---|---|---|
| `worker` | Building, fixing, running | Claude Opus 5.6, Claude Fable 5.2, GPT-6.2 Astra | xhigh |
| `reviewer` | Checking another's work, on another model family | GPT-6.2 Astra, Claude Opus 5.6, Claude Fable 5.2 | max |
| `researcher` | Finding things out, with sources | Claude Fable 5.2, Claude Opus 5.6, GPT-6.2 Astra | xhigh |
| `judge` | Deciding between options | Claude Opus 5.6, GPT-6.2 Astra, Claude Fable 5.2 | xhigh |

The first model of the list that your session can use runs. With none of them, the child runs on your session's model and
the answer to the call says so. When `enabledModels` is set, children use those models only.

A Markdown file in `~/.pi/agent/agents/` or, in a trusted project, `.pi/agents/` adds a role or replaces one:

```markdown
---
name: scout
description: Finds files and facts fast.
model: claude-haiku-5-5
thinking: medium
tools: bash, read
---
Answer the question in the brief. Give a file and line for each fact.
```

`tools` also takes `mcp:server` and `mcp:server/tool` with
[pi-mcp-adapter](https://www.npmjs.com/package/pi-mcp-adapter), and `skills` takes skill names or paths.

The model and level in a call win over the role's. A model that cannot run fails the call.

## Behavior

- A child succeeds when its last message stopped by itself and holds text. Anything else is a failure. The failure
  carries the text so far and the path of the session, and a message to the child continues it.
- A result arrives at the end of the current tool step, before the session settles, or at once when it is idle. Results
  that are ready together arrive together. After Escape they wait for your next message.
- `/reload` leaves children running. Quitting stops them, and a later run of the session can continue them.
- `pi -p` stays until its children and waits are through.
- After three rate limits in ten minutes a child goes one effort level down, to `high` at the lowest. It goes up again
  after thirty quiet minutes.
- A child's cost counts in the session's total.

## Settings

`~/.pi/agent/subagents.json`, all optional:

| Key | Default | Meaning |
|---|---|---|
| `maxConcurrent` | 16 | Children at work at once. Later ones wait in line |
| `maxDepth` | 2 | Levels of children below the main session |
| `extensions` | `"all"` | What a child loads: every installed extension, or a list of paths. A list makes children lighter. Extensions that a role's tools come from are added |
| `stallMinutes` | 20 | A child whose model sends nothing for this long is stopped |
| `models` | `[]` | Models to try after the role's own |
| `roles` | `{}` | `{ "worker": { "model": "...", "thinking": "..." } }` |

## Cost of a launch

Scripted provider, 64-core Linux machine, medians of 5 runs. Overhead is the time a call takes beyond the child's own
work. Nearly all of it is pi's start.

| Children | First request | Last request | Overhead | Longest stall of the parent | Memory per child |
|---|---|---|---|---|---|
| 1 | 0.88 s | 0.88 s | 0.90 s | 11 ms | 148 MB |
| 8 | 0.89 s | 0.96 s | 0.98 s | 56 ms | 146 MB |
| 16 | 0.91 s | 1.12 s | 1.14 s | 207 ms | 146 MB |

`npm run bench` measures this again.

## Other extensions

An extension can meet this one on `pi.events`:

- `subagents:roles` carries an array. Push the path of a directory with role files into it.
- `subagents:ended` carries a record of each finished pass: name, role, state, model, effort, turns, cost, duration and
  session file.

[pi-relay](https://github.com/ahrav/pi-relay) uses both.

## Development

`npm test` runs unit tests and tests with real pi processes on a scripted provider. `AGENTS.md` holds the rules for changes.
