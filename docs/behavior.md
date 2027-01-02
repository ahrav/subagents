# Behavior

What happens between your session and its children, by topic. [design.md](design.md) has the rules behind it, each with a
test.

## Results

- **Success.** A child succeeds when its last message stopped by itself and holds text. Anything else is a failure. The
  failure carries the text so far and the path of the session, and a message to the child continues it. It says how many
  messages the child had not read.
- **When it arrives.** A result arrives at the end of the current tool step, before the session settles, or at once when
  it is idle. Results that are ready together arrive together. After Escape they wait for your next message. A result that
  is on its way still arrives when a message starts the child's next pass.
- **Several that belong together.** The text of `Agent` asks your model to collect all related reports before it acts on
  any. Foreground calls of one message run side by side, and the model has all their results at its next step.
- **Background and foreground.** A child runs in the background unless the call sets `run_in_background: false`. Several
  calls in one message run side by side.
- **Messages.** A child at work reads a message at its next step. `mode: now` cuts the current step short, and
  `mode: stop` ends the child. A finished child goes on in its session. `get_subagent_result` without a name lists the
  last 40 children.
- **The head.** It names the child, its state and its task. Minutes and turns are those of the last pass.
- **Foreign text.** Only this package opens or closes a result. Text of a child or a command that imitates the tags
  arrives with `&lt;` in place of `<`.
- **Cost.** A child's cost counts in the session's total.

## Checks that a child ran

A result ends with a receipt where there is something to say: the tests, linters, type checks and builds that the child
ran, and how each one ended. It is written from the child's tool results, so "tests pass" is backed by a run or shown as
unproven.

| Receipt | Meaning |
|---|---|
| passed | The check ended with exit code 0, and its output speaks of no failure and not of zero tests |
| failed | The command ended with another exit code |
| not proven | The exit code can be that of another command, as in `npm test \| tail`, `npm test; echo done` or `npm test \|\| true`, or the output speaks against it. The receipt quotes the line that sums up |
| out of date | The child changed a file with `write` or `edit` after the check began |
| perhaps out of date | A shell command that can have changed a file came after it |

The last run of a command stands for all of its runs. Of a long list the receipt names eight and counts the rest. A script
that hides a failure behind exit code 0 and prints none counts as passed.

## Files that several children change

A child's `write` is refused in three cases: the file has changed since the child last read or wrote it, it has content
that the child never read, or another child is changing it. The refusal says to read the file first. So of two children
that rewrite one file, the second keeps the first one's change.

What a child writes through `bash` goes past this check, and so does a child whose role lacks the tool `read`.

## Long commands and waits

- **A long command.** When a child has been in one command for 30 minutes, your session hears of it once, and the command
  goes on. `commandMinutes` sets the time. A foreground call and a `get_subagent_result` with `wait` end early for that,
  and the results come later as messages. The session can then send the child a message with `mode: now`, or stop it.
- **A silent model.** A child whose model sends nothing for 20 minutes is stopped, and its pass counts as failed.
  `stallMinutes` sets the time. Running tools and announced retry delays do not count.
- **The output of `wait_for`.** A result holds up to 4,000 characters of the output. Where it leaves something out, it
  names a file with all of it. Only you can read that file, and it goes when the session ends. Where pi has kept the
  output itself, above 50 KB or 2,000 lines, the result names pi's file.
- **Print mode.** `pi -p` stays until its children and waits are through. Where a provider stops its own model, it ends with
  that error at once, and they end with it. Another extension can ask for a next request. It goes out at
  once where that extension loads before this one and the model has something to answer, or where its message is queued. An extension that loads behind this one and takes that request back ends the
  run, with its children and waits.

## Stops, faults and rate limits

- **A provider stops a request for its content.** The result gives the provider's words and the next step. The words
  tell what a call with the same brief does from then on, in this session, its later runs and its forks:

  | What ended the child | The same brief, unchanged |
  |---|---|
  | A content filter or a cyber policy, where the package knows each line of the end whole | Goes out at once to a model of another provider, and never again to one that stopped it |
  | A harm that the provider names, such as weapons or fraud, also beside a filter's code or in a field of the answer | Goes to no model |
  | Any other end that reads as a stop, a reason or a category that nobody knows, and a code that says that content was judged | Goes to no model until you say what the end was |
  | The model's own decline, in words known as one | Goes out to any model. It is no stop of a provider |
  | A throttle, an outage, a lost connection or another ordinary fault | Goes out to any model. Where pi takes the fault for a passing one, the child has tried again first |

  The provider is the maker of the model, whichever host serves it. Where the call names no model, `Agent` takes the
  next one of another provider. While the stopped child is still being sent again, a call with its brief is refused.
- **An end that nobody can name.** Call `Agent` with the same brief and a line of its own ahead of it. `fault: content filter`
  is for a content filter or a cyber policy, and the brief goes to another provider. `fault: ` with the cause, such as
  `fault: the connection broke`, is for an end that was no stop, and the brief goes out. A harm that the line names closes
  the brief. A line that is not sure changes nothing, and neither does one that says what the end was not. The subagent does
  not get the line. Where your provider's filter always says the same, add its line to `src/known-stops.ts`, and nobody is
  asked again.
- **A message to a child behind a stop** would send the stopped request again, so it is refused. Where the child has gone on
  to another provider, the message goes there, behind an end that nobody can name once you have said what it was.
- **A child behind a stop gives its result at once.** A `wait_for` of it and its own subagents end with it. pi does not try
  such a request again in a child, also where the words read as a throttle. Behind a content filter or a cyber policy an
  extension of the child can take it on to another provider. Behind a harm, and behind an end that nobody can name, no
  request that an extension asks for goes out. When a provider stops the summary that pi asks for at a full context, the
  result says so, and the child counts as stopped there.
- **An extension throws in a child.** The result names it. When a child's process ends badly behind a whole answer, the
  child is done and the result says how the process ended.
- **Rate limits.** After three in ten minutes a child goes one effort level down, to `high` at the lowest. It goes up
  again after thirty quiet minutes.

## Sessions and reloads

- **Where they lie.** Children keep their sessions beside yours. If yours keeps no file, theirs lie in a temporary folder
  until you quit, and so do your session's records of them, which they read.
- **`/reload`** leaves children running, except where it brings another version of this package that cannot take them
  over: they end then, and the session hears of it. A result that has not arrived yet arrives behind the reload, whichever
  later version comes. Where one process holds several sessions, each gets what is its own. A child that ends in the middle of such a reload counts as stopped, and its last words come with the
  notice. Waits end with a reload, and the session gets each command to start it again.
- **Quitting** stops children, and a later run of the session can continue them. Waits end with the session.
- **A crash.** The next run names the children that ended with the session, beside your next message.

## What a child gets from your session

- **Options.** A child keeps what `--no-extensions`, `--no-context-files`, `--no-skills`, `--no-mcp` and `--exclude-tools`
  took from your session. `--tools` names what your session calls itself; a child has the tools of its role.
- **Trust.** A child is trusted in your session's own folder if the session is. In another one it is trusted where pi's
  list of trusted folders or `defaultProjectTrust` says so.
- **The model's address.** A brief goes out once the child has its model at the address that your session has. An
  extension that sets another address has to be loaded in the child too.
- **Private texts.** What stands in a role file and in the call reaches the child by files that only you can read and by
  its pipe. Every user of the host can read a command line, and the child's has ids, names of models, levels and tools,
  and paths alone.
- **A program that runs pi inside.** No child starts until `extensions` in the settings lists what it may load, since pi
  cannot say what the program gave its session.
