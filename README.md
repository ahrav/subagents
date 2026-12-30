# subagents

This extension lets a [pi](https://pi.dev) session hand work to subagents. Your session gives a child a task, goes on
working, and gets the answer as a message. Each child is a pi process of its own with a saved session.

![The screen: subagents on the left, one run on the right with its strip of time and an opened test failure](docs/img/screen.png)

> **This is a niche extension.** I built it for the way I work, and its models, roles and defaults follow my own setup. It is
> an early version with a tested core. Most people are better served by one of these:
>
> - [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents): single subagents and scripted workflows with
>   many of them
> - [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents): subagents and workflows in the style of Claude
>   Code

## Install

```sh
pi install git:github.com/ahrav/subagents
```

Remove other packages that register a tool named `Agent` first.

## Use

Ask in your own words, and your model starts the children:

> Let a worker fix the flaky parser test, and have a reviewer check the change when it is done.

A strip above the prompt shows the children at work. `alt+w` opens [the screen](docs/screen.md), where you can watch, read,
message and stop them.

| Tool | What your model does with it |
|---|---|
| `Agent` | Starts a child on a task, in the background unless told to wait |
| `steer_subagent` | Sends a child a message, interrupts it or stops it. A finished child goes on in its session |
| `get_subagent_result` | Looks at what a child does, reads its result again, or lists the children |
| `wait_for` | Runs a shell command without a model and wakes your session when it ends, succeeds or changes its output |

| Role | For |
|---|---|
| `worker` | Building, fixing, running |
| `reviewer` | Checking another's work, on another model family where you have one |
| `researcher` | Finding things out, with sources |
| `judge` | Deciding between options |
| `scout` | Looking one thing up |
| `general-purpose` | Anything, on your session's own model |

A Markdown file adds a role of your own. [Roles and models](docs/roles.md) shows how, and which model a child runs on.

## What you can rely on

- **A result arrives once.** After Escape it waits for your next message.
- **A second opinion can come from another [model family](docs/roles.md#a-second-model-family),** such as GPT for the work of
  Claude.
- **Two children do not overwrite each other by accident.** `write` is refused where a file has changed since the child last
  saw it. Shell commands go past this check.
- **"Tests pass" comes with evidence.** A result names the checks that the child ran and says which ones passed, failed or
  prove nothing.
- **A command that hangs gets noticed.** Your session hears of one that takes longer than 30 minutes.

[Behavior](docs/behavior.md) has the details and the limits.

## Settings

The defaults work without a settings file. [Settings](docs/settings.md) lists what `~/.pi/agent/subagents.json` can change,
such as the number of children at once or the model of a role.

## More

| Page | What it has |
|---|---|
| [Watching and reading](docs/screen.md) | The strip, the screen, its keys and the command `/subagents` |
| [Roles and models](docs/roles.md) | The packaged roles, your own, a second model family |
| [Behavior](docs/behavior.md) | Results, checks, shared files, waits, stops, reloads, what a child inherits |
| [Settings](docs/settings.md) | Every key with its default |
| [Performance](docs/performance.md) | What a launch and the screen cost, and how to measure it |
| [Other extensions](docs/extensions.md) | Events and fields for packages that work with this one |
| [Design](docs/design.md) | The parts, the rules that the code keeps, and the plan |

## Credits

This package owes ideas to Claude Code and to a good number of other subagent projects. [Credits](docs/credits.md) says what
came from where.

## Development

`npm test` runs unit tests and tests with real pi processes on a scripted provider. `AGENTS.md` holds the rules for changes.
