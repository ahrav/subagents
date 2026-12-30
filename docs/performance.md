# Performance

## Cost of a launch

Scripted provider, 64-core Linux machine, medians of 5 runs. Overhead is the time a call takes beyond the child's own
work. Nearly all of it is pi's start.

| Children | First request | Last request | Overhead | Longest stall of the parent | Memory per child |
|---|---|---|---|---|---|
| 1 | 0.88 s | 0.88 s | 0.90 s | 11 ms | 148 MB |
| 8 | 0.89 s | 0.96 s | 0.98 s | 56 ms | 146 MB |
| 16 | 0.91 s | 1.12 s | 1.14 s | 207 ms | 146 MB |

`npm run bench` on the branch `evals` measures this again, and `npm run bench:ui` the table for the screen. To go there:
`git worktree add ../subagents-evals origin/evals`, then `npm ci`.

The four tools add about 5,000 characters to a session's tool text.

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
