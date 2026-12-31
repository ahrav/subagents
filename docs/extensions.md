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
child's session file has the path of that session's file, where it has one, in `parentSession`. By that a program that
looks through session files tells the file of a child from yours. A session that you fork names one too.

[pi-relay](https://github.com/ahrav/pi-relay) uses the first and the last of these events.
