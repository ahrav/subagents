# Design

subagents lets a pi session hand work to child agents. Each child is its own
`pi` process with a saved session.

## What the evidence asked for

The design follows a review of how subagent tools were used across a large set of real pi sessions.

| Finding | Design choice |
|---|---|
| Four launches in five start one child, in the background | One `Agent` call starts one child. Several calls in one message start several |
| A quarter of all children ran one shell command, so that their parent would wake later | `wait_for` runs a command without a model and wakes the parent |
| Steering is the second most used action | `steer_subagent` takes a name. A finished child starts a new pass with the message |
| Children use `bash`, `read`, `write` and `edit`, and little else | A child gets the tools its role lists. With a list of extensions in the settings it loads those and the ones that its tools come from |
| Pinned agent files silently replaced the requested model | The call wins. A model that cannot run fails the launch |
| Result previews were cut at 500 characters, so nearly every result cost a second call | Results arrive whole up to 10,000 characters, or to a share of what is free in the context |
| Runs last 15 to 90 minutes | Children keep running across `/reload` |

## Parts

| File | Role |
|---|---|
| `index.ts` | Entry, in the main session and in each child: tools and session events |
| `config.ts` | `subagents.json`: reading and validation |
| `roles.ts` | Role files: packaged, user, project |
| `models.ts` | Model lookup, families, effort levels |
| `stops.ts` | The kinds of a provider's stop, and which models each holds a brief back from |
| `ends.ts` | The ends on record, by child, provider and text, and what a sender's word and an answer end of them |
| `known-stops.ts` | The lines and codes by which providers name a content filter or a cyber policy, the numbers and words in a code that report a decision on content, the words of a model's own decline, and the lines whose cause nobody can tell |
| `manager.ts` | Launch, queue, stop, resume, records |
| `pass.ts` | One pass of one child: steering, progress, verdict |
| `tools.ts` | Which extensions and tool names a role needs in a child |
| `protocol.ts` | What a child reports to its parent |
| `process.ts` | The `pi --mode rpc` process |
| `inbox.ts` | When finished work reaches the parent |
| `waits.ts` | `wait_for` |
| `tags.ts` | The tags around a result and a wait, and foreign text without its imitations of them |
| `ladder.ts` | In a child: steps effort down at rate limits |
| `writes.ts` | In a child: refuses a `write` over what the child has not seen |
| `receipts.ts` | In a child: tells the parent of each check and each change of a file. In the parent: what a result says of them |
| `view.ts` | Strip above the prompt, how calls and results are drawn, `/subagents` |
| `screen.ts` | The screen: layout, keys, mouse |
| `reader.ts` | The window onto a run: scrolling, selection, open steps |
| `steps.ts` | How one step is drawn |
| `transcript.ts` | A session file as steps, spans of time and search |
| `jsonl.ts`, `proctree.ts` | Stream reader; process tree termination |

## Rules the code keeps

1. A pass succeeds only when its last assistant message stopped normally and
   holds text. Anything else is a failure that carries the partial text.
2. A child runs on the model and effort its launch receipt names. A level the
   model lacks is lowered, and the receipt says so.
3. One child's failure leaves its siblings running.
4. A finished pass reaches the parent once: by its notice, or by
   `get_subagent_result`, or as a foreground result. A new pass takes no result off
   its way. Where the session went without a word, its next run hears which children
   ended with it.
5. After the user presses Escape, results wait for the user's next message.
6. A queued steer is delivered, starts the next pass, or is named as not read in the
   result of a pass that failed. Two messages never start two processes on one session.
7. When the parent process ends, its children end. Their sessions can be resumed.
8. Commands of `wait_for` pass through the same `tool_call` guards as `bash`.
9. The children of a pair run on two families, and their answers arrive together.
10. While a child or a wait is at work, the strip says so, and says whether the session goes on by itself.
11. A frame of the screen draws the steps it shows. What tools printed is read when a step is opened.
12. A pass fails when an extension of the child takes its message and starts no
    run within five seconds. The extension's own work counts. Where a run is at
    work already, the parent hears that the child's model does not get the message.
13. `Agent` starts nothing when a call holds `schedule`, `isolated` or
    `max_turns`, and names the way to do it here.
14. Of two role files with one name, the later place wins: packaged, other
    packages, user, `.agents/agents`, `.pi/agents`. The last two count in a
    trusted project. A file with a bound that has no effect here takes the name away,
    and so does one that does not read or says too little. One that does not parse
    takes the name of the file away, and the one in its line `name:`.
15. A provider's stop is the reason of a pass until a whole answer follows it. A fault,
    an abort, an empty answer, one that was cut at a limit and a message that an
    extension takes leave it standing.
16. One stop is the word of one provider on the texts that one child had sent it and that no
    answer had followed. The provider is the maker of the model, whichever host serves it.
    The stop counts in this session, its later runs and its forks, also where those go on
    from a point ahead of it. Three facts change it: a later stop of that provider in that
    child, and then the stricter kind stands for the texts of both, also where two forks
    each had a pass of the child; a whole answer of that provider in that child; and the
    word of the sender, where nobody could name the kind (rule 39). An answer and a word end
    the stop on the texts that they are about, and a stop that another fork has on other texts
    of that child stays, with the kind that it had. Nothing ends a stop for
    a named harm. A message to a child counts as a text until an answer follows it, and
    messages that went out as one text count together too. One function gives the stops that
    stand behind a text and behind the record of the child that would send it. A call asks
    it, each start asks it, and each brief and message asks it again once the child has said
    where its model is, right ahead of the request. While a stopped child is still at work,
    a call with its brief goes nowhere. Rules 38 to 41 say what goes out behind a stop.
17. A child gets the session's word on trust, a yes or a no, in the session's own
    folder alone.
18. A brief goes to a provider that the call, a role file of the user, a setting or
    the user's own list of models names, or to the one that the session runs on. A
    login alone chooses none, and neither does a role file of a project or a package.
    A child gets the session's list at its start, or the word that there is none, and
    so do its own children.
19. A child goes on as it was started, save for the model behind a stop (rule 40). `resume`
    with another model or folder, or with `pair`, sends nothing. Each message and each
    start asks whether the session may send to the child's model as both are then, and
    otherwise sends nothing.
20. What an extension of a child throws is named in the child's result, and so is a
    process that ended badly behind a whole answer.
21. Without a list in the settings a child loads the extensions that the session
    loads: those of its command line, and what pi finds unless `--no-extensions`
    stands there. What the command line took from the session, a child does not get
    back: context files, skills, MCP servers, excluded tools.
22. No child starts while it is not known which extensions it may load: the settings
    do not read, or the session runs inside another program and the settings have no
    list.
23. A brief and a message go out once the child has answered which model it runs on
    and at which address. The session has to know that model at the same address.
24. A child runs the pi that runs the session, and never one from PATH.
25. The command line of a child holds no text of a role, a call or a brief, and no
    name that somebody gave.
26. A new child gets a random id that no session in its folder, no child and no name
    has.
27. Other extensions of the session hear of each pass, with its whole text, before it
    starts. Each result and each notice names its children by id, since a later child
    can take a name.
28. The first line of a new child's session file names the file of the session that
    started it, where that session has one. Without that the newest file can pass for
    the user's own session. A session that keeps no file names a private one, in the folder
    that goes with it. That has its records of children and of what was said of their ends,
    and nothing of the conversation. So its children know of a stop as those of any session
    do, also of one that came behind their start.
29. Text of a child, a provider or a command opens and closes no tag of a result or a
    wait in what a model reads: the first sign of each imitation is written as `&lt;`.
    Facts in the head of a tag are escaped too, since a model wrote the name and the
    task. The task is that of the last call that named one, and minutes and turns are
    both those of the last pass.
30. A child's `write` over a file goes through only while that file is as the child last
    read or wrote it, also in an earlier pass. Identity, size and time of change tell
    that, and the content is not read. A new file and an empty one that the child never
    read are free. An `edit` reads the file afresh, so it is not checked, and what it
    left unseen stays unseen. What `bash` writes goes past the check. A child without the
    tool `read` is not checked, since a refusal would leave it no way on.
31. From the look at a file to the end of a `write` or an `edit` a child holds a claim on
    it, a small file in a folder that only the user can open. A `write` or `edit` of
    another child on that file is refused meanwhile, and none waits, so two children
    cannot block each other. The holder renews its claim. One whose process is gone counts
    for ten seconds, and then one child alone takes it over.
32. The session hears once of each tool call of a child that takes longer than
    `commandMinutes`, and the call goes on. That covers the commands of a child's
    `wait_for` and those that a script of it runs. A script counts from its start. A
    child's call does not count while it waits for the child's own children, since the
    child hears what those do. The word is withdrawn when the call ends ahead of it.
    Nothing reaches a session in the middle of a step, so each foreground call and each
    wait of the session ends early for the word, and the results that it waited for
    arrive as messages. A wait that begins later in the same step ends after a second.
33. Where a result of `wait_for` leaves something out, it names a file with the whole
    output. That is pi's own file where pi has kept one. Otherwise it is one that only
    the user can read, in a folder that goes with the session. A run that nobody hears of
    leaves no file of pi behind.
34. Two outputs of `until: change` are equal when their whole content and their exit code
    are. The name of pi's file does not count, and a change that pi's cut hides does.
    Where pi could keep no more than a part, the wait ends and says so.
35. A result carries a receipt of the checks that the child ran in that pass: tests, linters,
    type checks and builds, also those of its `wait_for`, its scripts and its own children.
    The extension takes it from tool results. It stands in a tag of its own behind the
    child's words, and those cannot imitate that tag. Without a check it says so where the
    child changed a file or its words speak of a check, and otherwise there is none.
36. A check has passed only where it ended with exit code 0, nothing but `&&` joins the
    commands of its line, and its output speaks of no failure and of some test. Any other
    line is not proven, and the receipt quotes the line of the output that sums up. Each
    check has the time at which it began, and each change the time at which it was
    through, so the order holds across a child and its own children. A check is out of
    date once a `write` or an `edit` was through after it began. A command that can have
    changed a file makes it perhaps out of date. The receipt names what came after it.
    A receipt stands behind the answer of its own pass alone, also in a fork.
37. Foreground calls of one message run side by side, and the model takes its next step
    with the results of all of them. The text of `Agent` rests on this where it tells the
    model to collect the reports that belong together.
38. One function says which end is which, and it reads all evidence first: the text, a body
    of the provider in it, the typed reason, pi's own note on a failed answer, and each
    other field and note. Then the first of these counts. (a) A content filter or a cyber
    policy, only where each line and field is known whole and one code stands in all of
    them, also in a bracket behind a line. `known-stops.ts` holds the lines and the codes. A
    typed reason alone counts where it is one of those, and so does a code in pi's note in
    the one form that pi gives it. An extension can write
    `Provider stopped with: content_filtered` over any end. So that sentence counts only
    beside the typed reason, or beside a known text or code of the provider, and the record
    keeps the typed reason. Of a failed summary pi gives the text alone, and no extension
    writes over that, so there the sentence counts by itself. The brief then goes out,
    unchanged and at once, to a model of another provider: the one that the call names, or
    else the next one in the order that `Agent` follows anyway. (b) An ordinary fault, where
    nothing speaks of a stop. It holds nothing back, and a child tries again as pi does. A
    throttle, an outage and a lost connection are one whatever exception carries them, and
    whatever code stands beside them that names no harm and reports no decision on content.
    An exception says by its type what failed. One of the service, of access or of signing
    is an ordinary fault, also where its sentence speaks of a guardrail or a policy, since
    these can fail or bar an account. Its sentence counts only where it names a harm, has
    the code of a stop, or says that the content itself was blocked, flagged or unsafe. A
    validation error and a model error hand on what the model's maker said, so there the
    sentence counts. (c) A harm that is named. It closes the brief to every model. (d) The
    model's own decline, in words that are known as one. It is no stop and holds nothing
    back. (e) Anything else is a question to the sender: words that read as a stop, a reason
    or a category that nobody knows, a 400 without a body, and a stream of Bedrock that
    ended without a reason. Letters that are not Latin count as unknown there. A code in a
    field or a note asks where nobody knows it. A code in the body of a provider asks only
    where `known-stops.ts` has its number or a word of its name, since these report a
    decision on content. One in letters that are not Latin asks too, save beside a throttle
    or an outage. Each other code in a body is an ordinary fault, such as
    `failed_to_download_image`, and so is one by which the check of the content failed
    itself, such as `timeout.data_inspection`. So a word that the list of harms lacks leads
    to a question, and to no second request. The result and each refusal give the next step,
    and none asks for other words.
39. An end that nobody can name holds a brief back from every model until its sender says
    what it was. An answer of another provider in the same child says nothing of it. The
    sender puts the line `fault:` ahead of the same brief. A content filter or a cyber
    policy opens the way to other providers, and a cause that is no stop opens it to all,
    where the line affirms it. A named harm closes it, also in quotes. Silence, a doubt, a
    cause that the line rules out and a line that says none of these open nothing. A line
    counts once, and for an end that came ahead of it: the one whose words the refusal quotes,
    with its own texts. Ahead of a message to a child that is the end in the child's record on
    this branch, and another fork's end in that child asks for a line of its own. The child
    does not get the line.
40. A message to a child would send its whole record, so it goes to none whose model the
    stop holds back, at work or not. A child that has gone on to another provider goes on
    there. The order of models that its extensions get leaves out each provider that stopped
    something in its record. In the child itself a harm and an end that nobody can name hold
    the record back from every model, and a filter's stop holds it back from its own
    provider, in each later pass too. A child begins each pass with the stops that its
    parent has on record, and a reload in the child keeps them. Where one process of a child
    gets another session, the stops go with the session that had them, its forks, and each
    session with a part of the same history. Any other session begins without them. The child asks right ahead
    of each request whether one of them holds it back, whatever asks for it: a notice, a
    message in line, a new try of pi, a summary of a full context or of a branch, a request
    that keeps the cache warm, or an extension. A router, which pi asks for a model at each
    request, can name one of any maker, so each filter's stop holds the record and the brief
    back from it. So an extension can take a child on to another provider behind a filter's
    stop alone. A summary that a provider stopped counts as the last end of the child, and
    for the texts that the child had read when pi asked for the summary. pi can ask for one
    ahead of the message that begins a pass, and a message can come while it is on its way.
    Such a message was not stopped. The child's
    session file does not tell of a stopped summary, so the parent saves it at once. The
    result names each message that was not read. Where no whole answer has followed a stop,
    the pass ends as soon as the child settles: neither a wait nor a child of its own holds
    it open, also where an extension gave it another model. A print run whose own model was
    stopped ends with that error in the same way, unless another extension asks for a next
    request. An interactive session goes on, since its user reads the stop.
41. A record of an earlier version has the words of a stop alone, and some stops it does not
    have. Where such a child failed or was stopped, its session file tells the kind and the
    provider. Where that file is gone, the words do.

## Sources of the codes

The numbers and words by which a code reports a decision on content are from public lists, read whole on 2 January 2027:

| Maker | Lists | Codes | Those that report a decision |
|---|---|---|---|
| OpenAI | [Guide](https://developers.openai.com/api/docs/guides/error-codes), [client](https://github.com/openai/openai-node), [images](https://developers.openai.com/api/docs/guides/image-generation) | 39 | `invalid_prompt`, `bio_policy`, `misalignment_policy_violation`, `image_content_policy_violation`, `moderation_blocked` |
| Azure OpenAI | [English](https://learn.microsoft.com/en-us/azure/foundry-classic/foundry-models/concepts/content-filter), [Chinese](https://learn.microsoft.com/zh-cn/azure/foundry-classic/foundry-models/concepts/content-filter) | 1 | `content_filter` |
| Z.ai | [English](https://docs.z.ai/api-reference/api-code), [Chinese](https://docs.bigmodel.cn/cn/api/api-code) | 34 | `1301` |
| MiniMax | [English](https://platform.minimax.io/docs/api-reference/errorcode), [Chinese](https://platform.minimaxi.com/docs/api-reference/errorcode) | 49 | `1026`, `1027`, `1040`, `1046` |
| Alibaba Model Studio | [English](https://www.alibabacloud.com/help/en/model-studio/error-code), [Chinese](https://help.aliyun.com/zh/model-studio/error-code) | 217 | `DataInspectionFailed`, `data_inspection_failed`, `IPInfringementSuspect`, `FaqRuleBlocked`, `CustomRoleBlocked` |
| BytePlus ModelArk | [English](https://docs.byteplus.com/en/docs/modelark/error-codes) | 111 | The 21 with `SensitiveContentDetected` |
| Volcengine Ark | [Chinese](https://docs.volcengine.com/docs/ark/error-codes) | 211 | The 23 with `SensitiveContentDetected`, the 4 with `RiskDetection`, `InputContentBlocked`, `content_filter` |

`tests/support/codes.jsonl` has each code of these lists, and a test reads every one. To add a list, add its line there. Azure also
writes `content_filter_error` into an answer of status 200, where its filter failed. No failed request carries that, so it is not
counted. `content` and `block` alone report no decision: `unsupported_content` speaks of a form, and
[Groq](https://console.groq.com/docs/spend-limits) gives `blocked_api_access` at a spend limit.

## Known limits

- A child that answered a brief whole goes on at its provider, also where that provider stopped the same brief in another
  child later.
- A record of an earlier version names no stop that an answer followed in the same pass, so a harm that was named there
  closes nothing.
- pi repeats a failed summary by itself where it takes the fault for a passing one. The parent ends the pass while pi waits
  ahead of that try. Where the settings cut the wait to a few milliseconds, a second request can go out first.
- The client of a provider can send one request several times by itself. The AWS SDK does so up to three times at a throttle
  and at a fault of the server, also where the answer names a harm.
- A message that a provider stopped in another child counts in the child that gets it now from its next pass on, so an extension
  can take that child to the provider within this pass.
- pi tells nobody how a summary of a branch or a request that keeps the cache warm ended, so a stop of one leaves no record.
- pi does not say which model a router asked for a summary, so a stop of that summary counts for the router and for no maker.
- pi drops the type of an error inside a stream of Bedrock where that type does not end in `Exception`. Its sentence alone
  then says what failed.
- An extension of a child that sends a request to a model by itself, and not through pi's session, passes none of these checks.
- In the user's own session pi asks for summaries and keeps the cache warm as it does without this package.

## Plan

Each slice lands with its tests.

1. Core: launch, results, steering, resume, stop, queue, records, reload.
2. `wait_for`.
3. Families: `against`, `family: other`, pairs, one challenge round.
4. Evals, on the branch `evals`: tool adherence, launch cost, scout models, decision models.
5. The strip, the screen and `/subagents`.
6. Standing roles, after a trial.
7. Decision models, if a use proves its worth. The feature is opt-in: a setting in `subagents.json` names the model, and
   without that setting the package calls no decision model and needs no key for one. The first candidate is `wait_for`,
   where the model would judge whether a change in the output is worth waking the session.
