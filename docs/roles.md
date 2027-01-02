# Roles and models

A role adds instructions to pi's system prompt. It can also name tools, models and an effort level. The model and level in
a call win over the role's.

## Packaged roles

| Role | For | Models, in order | Effort |
|---|---|---|---|
| `worker` | Building, fixing, running | Claude Opus 5.6, Claude Fable 5.2, GPT-6.2 Astra | xhigh |
| `reviewer` | Checking another's work, on another model family | GPT-6.2 Astra, Claude Opus 5.6, Claude Fable 5.2 | max |
| `researcher` | Finding things out, with sources | Claude Fable 5.2, Claude Opus 5.6, GPT-6.2 Astra | xhigh |
| `judge` | Deciding between options | Claude Opus 5.6, GPT-6.2 Astra, Claude Fable 5.2 | xhigh |
| `scout` | Looking one thing up | Claude Haiku 5.5, Claude Sonnet 5.6 | medium |
| `general-purpose` | Briefs and skills that ask for it by name. It has the tools of a new session and starts no subagent | Your session's model | Your session's level |

The first model of the list that your session can use runs. With none of them, and no second family to take, the child
runs on your session's model and the answer to the call says so.

## A second model family

A second family can catch what the first one misses.

- `against: "<name>"` starts a child on another family than the one it checks. A call that also names a model of the
  author's own family fails, and its answer says which family that is. Behind a child that was stopped the check stays
  outside of each family that worked for that child.
- `pair: true` runs one brief on two families that do not see each other. Both answers arrive together.
- `resume` with `against` hands a finished child the other's answer, for one round of challenge.

A new child with `against` and a pair need a second family, and the call fails where none is usable. The `reviewer` role
prefers another family than your session's. Where none of its models is usable, it takes one of another family, and the
answer says which.

## Your own roles

A Markdown file adds a role or replaces one. It lies in `~/.pi/agent/agents/` or, in a trusted project, in
`.agents/agents/` or `.pi/agents/`. The later place wins.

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

| Key | Takes |
|---|---|
| `tools` | Names of tools, and `mcp:server` or `mcp:server/tool` with [pi-mcp-adapter](https://www.npmjs.com/package/pi-mcp-adapter) |
| `skills` | Names of skills that your session has. In your own role files it takes absolute paths too |
| `delegates: false` | Keeps the `Agent` tools out of a role without a `tools` list |
| `enabled: false` | Gives no role, and takes the name from the places before it |

Some files give no role and take its name from the places before them too, since an earlier role of that name can do more.
The start of the session and a call for the role say why.

- A file that sets `disallowed_tools`, `excludeTools`, `isolated`, `extensions: false`, `exclude_extensions`,
  `permission`, `max_turns` or `toolBudget`. These keys bound a role in other packages and have no effect here. An empty
  value, `false` or 0 sets no bound, except for `extensions`, where `false` and an empty list do.
- A file that does not read, has no description or names no level that there is.

A list of names under `extensions` has no effect: the role runs, and the answer to the call says so.

## Which model a child may use

- **Several providers.** With logins at more than one, list the models you want in `enabledModels`. Without a list a child
  runs at the provider of your session, unless the call, a setting or a role file in `~/.pi/agent/agents/` names another
  one as `provider/model`. A role file of a project or of another package names a model alone: its model is looked for at
  your session's provider.
- **A list of models.** When `enabledModels` is set, or `--models` or `/scoped-models` holds your session to a list,
  children and their own children use those models and the one that your session runs on. A list that fits no model counts
  as none.
- **A model that a call names and that cannot run** fails the call, also where only another provider or, for an id such as
  `us.anthropic.claude-opus-5-6` or `azure/gpt-6.2`, only another route has it.

## Going on with a child

`resume` continues a child as it was started. A call that names another model or folder with it, or asks for a pair,
fails. Another role, level or name is not taken, and the answer says so. `against` with `resume` needs an answer that is
whole.

A message to a child fails in these cases:

- Your session may not send to the child's model as things stand: your list no longer has it, or you have no list and it
  is at another provider that nobody named.
- The child ended ahead of its first answer, so it has no session to go on in.
- A provider's stop holds the child's record back from its model. [Behavior](behavior.md#stops-faults-and-rate-limits)
  says what to do then.

A child at work can have gone on to another model, as a guard does behind a stop. The message goes there too where your
list has that model. It also does where that model is at the provider of the child's own one, and your session may still
use the child's own one.

`Agent` refuses `schedule`, `isolated` and `max_turns`, which other packages take, and its answer names the way to do each
here.
