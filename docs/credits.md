# Credits

I read a good number of subagent projects before writing this one, and it owes them these ideas. The code here was
written for this package.

| Project | What this package took from it |
|---|---|
| [Claude Code](https://code.claude.com/docs/en/sub-agents) | The `Agent` tool with `subagent_type` and `run_in_background`, and roles as Markdown files |
| [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) | The names `steer_subagent` and `get_subagent_result`, results that arrive together at the end of a step and wait after Escape, the live view above the prompt, and a transcript that follows a child at work |
| [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) | The role names `scout`, `researcher`, `worker` and `reviewer`, and one screen to browse, read and steer children |
| [pi-fabric](https://github.com/fabric-runtime/pi-fabric) | The inbox for finished work, and a limit on silent models that rests while tools run |
| [gotgenes/pi-subagents](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-subagents) | A result that was read once does not arrive a second time |
| [fitchmultz/pi-subagents](https://github.com/fitchmultz/pi-subagents) | Results sized to the free context of the parent |
| [pi-dynamic-workflows](https://github.com/QuintinShaw/pi-dynamic-workflows), [pi-child](https://github.com/kvidzibo/pi-child) | A child has succeeded only when its last message is complete |
| [@ferris1225/pi-subagents](https://www.npmjs.com/package/@ferris1225/pi-subagents) | A model that cannot run fails the call, and a message to a child is tracked until the child reads it |
| [pi-background-tasks](https://github.com/ismailsaleekh/pi-background-tasks) | A call is checked in full before anything starts |

If your project is missing here, please open an issue.
