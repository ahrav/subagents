# Working with other extensions

An extension can meet this one on `pi.events`:

- `subagents:roles` carries an array each time a session looks a role up. Push the path of a directory with role files into it.
  Its property `ctx` is the context of that session. The first event can come ahead of your own `session_start`. Read `ctx`
  while the event runs, since pi ends a context at a reload.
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
child's session file has the path of that session's file in `parentSession`. Where that session keeps no file, it is the path of a
private one with its records of children alone, which goes when the session ends. By that a program that
looks through session files tells the file of a child from yours. A session that you fork names one too.

## What a session keeps of a stop

The session has a custom entry `subagents` for each change of a child. Its field `stop` has the provider's words of a stop that
no answer has followed. Its field `stops` has an item for each provider that stopped something in the child's record:
`by`, the maker of the model, such as `anthropic`; `words`, those of the provider; `rawStopReason`, the typed reason of that
answer where it had one; `of`, the SHA-256 of each text that was stopped, without the space around it; and `kind`:

| `kind` | The texts are held back from |
|---|---|
| `filter` | The models of that provider |
| `harm` | Every model |
| `unknown` | Every model, until the sender says what the end was |
| `over` | None. A whole answer of that provider followed, or the sender called it no stop |

In the child that was stopped the same counts for each request that an extension asks for: behind a `filter` it can take the child on
to a model of another provider, and behind a `harm` or an `unknown` end this package cuts the run, and no request goes out.

The model's own decline leaves neither field. An entry of an earlier version has no `stops`. The child's session file then
tells them, or the words in `stop` where that file is gone.
An entry `subagents-answer` holds what a sender said of ends of the kind `unknown`: `said`, the `kind` that it gave them, and
`of`, each end by the `id` of its child, `by`, and in an `of` of its own the SHA-256 of each text that it is about. An entry of an
earlier version has no such list and is about each end of that child and provider. Where two forks each had a pass of one child,
`stops` can have two items of one provider.

A text for `Agent` or `steer_subagent` can begin with a line `fault:` that says what an end was. This extension reads it from the
call as the model wrote it. So an extension that reads such a line too can take it off the text, and one line serves both.

[pi-relay](https://github.com/ahrav/pi-relay) uses the first and the last of these events.
