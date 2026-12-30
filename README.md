# subagents

Subagents for [pi](https://pi.dev). A session hands a brief to a child, goes on working, and gets the child's answer as a
message. Each child is a pi process of its own with a saved session.

> **This is a niche extension.** I built it for the way I work, and its models, roles and defaults follow my own setup.
> Most people are better served by one of these:
>
> - [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents): single subagents and scripted workflows with
>   many of them
> - [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents): subagents and workflows in the style of Claude
>   Code

![The screen: subagents on the left, one run on the right with its strip of time and an opened test failure](docs/img/screen.png)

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

The four tools add about 4,600 characters to a session's tool text.

## Watching and reading

A strip above the prompt stays there as long as anything is at work:

```
⠼ Waiting for 2 subagents  This session goes on by itself when one is done.      alt+w opens
  parser-fix  bash npm test · 40s                                          5 turns · 1m05s
  api-review  thinking, after read src/table.ts                              2 turns · 36s
```

| First row | Meaning |
|---|---|
| `Waiting for …` | Your session has ended its turn, or stands in a call that waits. It goes on by itself |
| `… at work` | Your session works as well |
| `… still at work` | You pressed Escape. Results come with your next message |
| `… ready` | The same, and the work is done |

The mark turns while something is at work. A step that takes longer than five seconds shows its own time.

`alt+w` or `/subagents` opens the screen.

- **The list** has the children at work first, then the ended ones, latest first.
- **The run** shows every message, thought and tool call from the first to the last, and follows a child that is at
  work. `enter` opens a step: the whole command and output, or the diff.
- **The strip of time** above the run shows where the time went. `•` is the model, `━` a tool, `◆` a file change and `✗` a
  failure. The heavy part is what is on screen. In fullscreen mode a click goes to that moment. Time in which nothing
  ran is left out.

| Key | Does |
|---|---|
| `↑` `↓`, `pgup` `pgdn`, `g` `G` | Move by step, by page, to the start or the end |
| `enter` | Open or fold a step |
| `/`, then `n` `N` | Find text, also in what tools printed |
| `e` `E`, `w` `W` | Next or previous failure, or file change |
| `s` | Send a message. A finished child goes on in its session |
| `x` twice | Stop the child |
| `tab` | Next child |
| `a` | Start a child yourself, from the list |
| `?` | All keys |

From 104 columns on, list and run stand side by side. A narrower terminal shows one at a time.

`/subagents` also takes `<name>`, `tell <name> <message>`, `stop <name>`, `run <role> <brief>` and `roles`.

## Two model families

A second family can catch what the first one misses.

- `against: "<name>"` starts a child on another family than the one it checks.
- `pair: true` runs one brief on two families that do not see each other. Both answers arrive together.
- `resume` with `against` hands a finished child the other's answer, for one round of challenge.

These calls fail when no second family is usable. The `reviewer` role prefers another family than your session's. Where none of
its models is usable, it takes one of another family, and the answer says which.

With logins at more than one provider, list the models you want in `enabledModels`. Without that list a child runs at the
provider of your session, unless the call, a setting or a role file in `~/.pi/agent/agents/` names another one as
`provider/model`. A role file of a project or of another package names a model alone: its model is looked for at your
session's provider.

## Roles

| Role | For | Models, in order | Effort |
|---|---|---|---|
| `worker` | Building, fixing, running | Claude Opus 5.6, Claude Fable 5.2, GPT-6.2 Astra | xhigh |
| `reviewer` | Checking another's work, on another model family | GPT-6.2 Astra, Claude Opus 5.6, Claude Fable 5.2 | max |
| `researcher` | Finding things out, with sources | Claude Fable 5.2, Claude Opus 5.6, GPT-6.2 Astra | xhigh |
| `judge` | Deciding between options | Claude Opus 5.6, GPT-6.2 Astra, Claude Fable 5.2 | xhigh |
| `scout` | Looking one thing up | Claude Haiku 5.5, Claude Sonnet 5.6 | medium |
| `general-purpose` | Briefs and skills that ask for it by name. It has the tools of a new session and starts no subagent | Your session's model | Your session's level |

The first model of the list that your session can use runs. With none of them, and no second family to take, the child
runs on your session's model and the answer to the call says so. When `enabledModels` is set, or `--models` or
`/scoped-models` holds your session to a list, children and their own children use those models and the one that your
session runs on. A list that fits no model counts as none.

A Markdown file in `~/.pi/agent/agents/` or, in a trusted project, `.agents/agents/` or `.pi/agents/` adds a role or
replaces one. The later place wins:

```markdown
---
name: tester
description: Writes the missing tests for a change.
model: claude-sonnet-5-6
thinking: high
tools: bash, read, edit, write
---
Write tests for the change in the brief. Run them, and break the code once to see each one fail.
```

`tools` also takes `mcp:server` and `mcp:server/tool` with
[pi-mcp-adapter](https://www.npmjs.com/package/pi-mcp-adapter), and `skills` takes names of skills that your session has.
In your own role files it takes paths too.

`delegates: false` keeps the `Agent` tools out of a role without a `tools` list.

A role file with `enabled: false` gives no role, and takes the name from the places before it. So does one with
`disallowed_tools`, `excludeTools`, `isolated`, `extensions: false`, `exclude_extensions`, `permission`, `max_turns` or
`toolBudget`. These keys bound a role in other packages and have no effect here. A file that does not
read, has no description or names no level that there is takes the role of its name away too, since an earlier role of that
name can do more. The start of the session and a call for the role say why. A list under `extensions` has no effect either: the role runs, and the answer to the call says so.

The model and level in a call win over the role's. A model that cannot run fails the call, also where only another
provider or, for an id such as `us.anthropic.claude-opus-5-6` or `azure/gpt-6.2`, only another route has it.

`resume` continues a child as it was started. A call that names another model or folder with it, or asks for a pair, fails.
Another role, level or name is not taken, and the answer says so. A message to a child fails when
your session may not send to the child's model as things stand: your list no longer has it, or you have no list and it is
at another provider that nobody named. A child at work can have gone on to another model, as a guard does behind
a stop. The message goes there too where your list has that model. It also does where that model is at the provider of the
child's own one, and your session may still use the child's own one. A child that ended ahead of its first answer has no
session to go on in, so a message to it fails too. `against` with `resume` needs an answer that is whole.

`Agent` refuses `schedule`, `isolated` and `max_turns`, which other packages take, and its answer names the way to do each
here.

## Behavior

- A child succeeds when its last message stopped by itself and holds text. Anything else is a failure. The failure
  carries the text so far and the path of the session, and a message to the child continues it. It says how many messages
  the child had not read.
- The head of a result names the child, its state and its task. Minutes and turns there are those of the last pass. Text of a
  child or a command that imitates the tags of a result arrives with `&lt;` in place of `<`, so nothing but this package opens
  or closes a result.
- A child's `write` is refused where the file has changed since the child last read or wrote it, where the child never read it,
  and while another child is changing it. The refusal says to read the file first. So of two children that rewrite one file,
  the second keeps the first one's change. What a child writes through `bash` goes past this check, and so does a child whose
  role lacks the tool `read`.
- When a provider stops a child's request for its content, the result gives the provider's words. A call with the same
  brief is then refused under every name, role and model, in this session, its later runs and its forks. While the child
  is still being sent again, such a call is refused too, and it may go out once an answer has come.
- A message to a child behind such a stop would send its stopped request again. An extension that guards stops takes it.
  Where the child can lack that extension, because of `--no-extensions` or of a list under `extensions`, the message fails.
- When an extension throws in a child, the result names it. When a child's process ends badly behind a whole answer, the
  child is done and the result says how the process ended.
- A brief goes out once the child has its model at the address that your session has. An extension that sets another
  address has to be loaded in the child too.
- What stands in a role file and in the call reaches the child by files that only you can read and by its pipe. Every
  user of the host can read a command line, and the child's has ids, names of models, levels and tools, and paths alone.
- Children keep their sessions beside yours. If yours keeps no file, theirs lie in a temporary folder until you quit.
- A child is trusted in your session's own folder if the session is. In another one it is trusted where pi's list of
  trusted folders or `defaultProjectTrust` says so.
- A result arrives at the end of the current tool step, before the session settles, or at once when it is idle. Results
  that are ready together arrive together. After Escape they wait for your next message. A result that is on its way still
  arrives when a message starts the child's next pass.
- The text of `Agent` asks your model to collect all reports that belong together before it acts on any. Foreground calls of
  one message run side by side, and the model has all their results at its next step.
- When a child has been in one command for 30 minutes, your session hears of it once, and the command goes on. A foreground call
  and a `get_subagent_result` with `wait` end early for that, and the results come later as messages. The session can then
  send the child a message with `mode: now`, or stop it.
- A result of `wait_for` holds up to 4,000 characters of the output. Where it leaves something out, it names a file with all of
  it. Only you can read that file, and it goes when the session ends. Where pi has kept the output itself, above 50 KB or 2,000
  lines, the result names pi's file.
- Behind a child's answer stands a receipt where there is something to say: the tests, linters, type checks and builds that
  it ran, and how each one ended. This package writes it from the child's tool results, so "tests pass" is backed by a run
  or shown as unproven. Only a command with exit code 0 and without a pipe, `;` or `||` counts as passed, since
  `npm test | tail` ends with 0 whatever happened. A check that began before the child's last change of a file is out of
  date. A script that hides a failure behind exit code 0 and prints none still counts as passed.
- A child keeps what `--no-extensions`, `--no-context-files`, `--no-skills`, `--no-mcp` and `--exclude-tools` took from
  your session. `--tools` names what your session calls itself; a child has the tools of its role.
- In a program that runs pi inside, no child starts until `extensions` in the settings lists what it may load, since pi
  cannot say what the program gave its session.
- `/reload` leaves children running, except where it brings another version of this package that cannot take them over:
  they end then, and the session hears of it. Quitting stops children, and a later run of the session can continue them.
  Where the session crashed, that run names the children that ended with it, beside your next message. Waits end with the
  session and with a reload.
- `pi -p` stays until its children and waits are through.
- After three rate limits in ten minutes a child goes one effort level down, to `high` at the lowest. It goes up again
  after thirty quiet minutes.
- A child's cost counts in the session's total.

## Settings

`~/.pi/agent/subagents.json`, all optional. While the file cannot be read, or its `extensions` is no list, no child starts:

| Key | Default | Meaning |
|---|---|---|
| `maxConcurrent` | 16 | Children at work at once. Later ones wait in line |
| `maxDepth` | 2 | Levels of children below the main session |
| `extensions` | `"all"` | What a child loads: the extensions that your session loads, also those of its command line, or a list of paths. A list makes children lighter. Extensions that a role's tools come from are added, also one that takes the place of a tool of pi |
| `stallMinutes` | 20 | A child whose model sends nothing for this long is stopped |
| `commandMinutes` | 30 | Your session hears once of a child's command that takes longer than this. The command goes on |
| `key` | `"alt+w"` | Opens the screen. An empty text binds no key |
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

`npm run bench` on the branch `evals` measures this again, and `npm run bench:ui` the next table. To go there:
`git worktree add ../subagents-evals origin/evals`, then `npm ci`.

## Cost of the screen

A run is read from its session file. What tools printed stays on disk until a step is opened, and a frame draws the
steps it shows, so a frame costs the same in a short run and in a long one. Reading yields to the terminal every few
milliseconds. Medians on generated runs, 100 by 40 cells, Node 26:

| Session file | Steps | Open | Scroll and draw | Find in everything |
|---|---|---|---|---|
| 0.1 MB | 50 | 0.5 ms | under 0.01 ms | 0.5 ms |
| 3.3 MB | 500 | 4 ms | under 0.01 ms | 5 ms |
| 35 MB | 5,000 | 37 ms | under 0.01 ms | 46 ms |

While no child is at work the screen draws nothing by itself.

## Other extensions

An extension can meet this one on `pi.events`:

- `subagents:roles` carries an array. Push the path of a directory with role files into it.
- `subagents:begun` comes each time a pass is put in line, ahead of its start and of the tool's result: id, name, role,
  label, model, effort, working directory, the folder of its session, `pass`, `task` with the whole text so far, and `call`, the
  id of the tool call. A message that joins the text in line comes with `became: brief`. Where the user started it there is no `call`.
- `subagents:told` comes behind a message that the user sent by the screen or by `/subagents tell`: id, `bytes`, and what
  `became` of it.
- `subagents:ended` carries a record of each finished pass: id, name, role, state, model, effort, turns, cost, duration and
  session file. A child that ended in line has one too.

The results of the three `Agent` tools and the message `subagents-notice` name their children in `details.children`, each
with id, name, state and pass. On `steer_subagent`, `details.became` is `read`, `brief`, `resumed`, `taken` or `stopped`. A
child's environment has the id of the session that started it in `PI_SUBAGENT_PARENT_SESSION`. The first line of a new
child's session file has the path of that session's file, where it has one, in `parentSession`. By that a program that
looks through session files tells the file of a child from yours. A session that you fork names one too.

[pi-relay](https://github.com/ahrav/pi-relay) uses the first and the last of these events.

## Credits

I read a good number of subagent projects before writing this one, and it owes them these ideas. The code here was
written for this package.

| Project | What this package took from it |
|---|---|
| [Claude Code](https://code.claude.com/docs/en/sub-agents) | The `Agent` tool with `subagent_type` and `run_in_background`, and roles as Markdown files |
| [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) | The names `steer_subagent` and `get_subagent_result`, results that arrive together at the end of a step and wait after Escape, the live view above the prompt, and a transcript that follows a child at work |
| [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) | The role names `scout`, `researcher`, `worker` and `reviewer`, and one screen to browse, read and steer children |
| [pi-fabric](https://github.com/fabric-runtime/pi-fabric) | The inbox for finished work, and a limit on silent models that rests while tools run |
| [gotgenes/pi-subagents](https://github.com/gotgenes/pi-packages) | A result that was read once does not arrive a second time |
| [fitchmultz/pi-subagents](https://github.com/fitchmultz/pi-subagents) | Results sized to the free context of the parent |
| [pi-dynamic-workflows](https://github.com/QuintinShaw/pi-dynamic-workflows), [pi-child](https://github.com/kvidzibo/pi-child) | A child has succeeded only when its last message is complete |
| [@ferris1225/pi-subagents](https://www.npmjs.com/package/@ferris1225/pi-subagents) | A model that cannot run fails the call, and a message to a child is tracked until the child reads it |
| [pi-background-tasks](https://github.com/ismailsaleekh/pi-background-tasks) | A call is checked in full before anything starts |

If your project is missing here, please open an issue.

## Development

`npm test` runs unit tests and tests with real pi processes on a scripted provider. `AGENTS.md` holds the rules for changes.
