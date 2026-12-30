# Settings

The file is `~/.pi/agent/subagents.json`, and every key is optional:

```json
{
  "maxConcurrent": 8,
  "roles": { "worker": { "thinking": "high" } }
}
```

While the file cannot be read, or its `extensions` is neither `"all"` nor a list of paths, no child starts. A program that
runs pi inside needs such a list, since pi cannot say what the program gave its session.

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
