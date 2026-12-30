# Watching and reading

## The strip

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

## The screen

`alt+w` or `/subagents` opens it.

- **The list** has the children at work first, then the ended ones, latest first.
- **The run** shows every message, thought and tool call from the first to the last, and follows a child that is at
  work. `enter` opens a step: the whole command and output, or the diff.
- **The strip of time** above the run shows where the time went. `•` is the model, `━` a tool, `◆` a file change and `✗` a
  failure. The heavy part is what is on screen. In fullscreen mode a click goes to that moment. Time in which nothing
  ran is left out.

## Keys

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

## Commands

`/subagents` also takes `<name>`, `tell <name> <message>`, `stop <name>`, `run <role> <brief>` and `roles`.
