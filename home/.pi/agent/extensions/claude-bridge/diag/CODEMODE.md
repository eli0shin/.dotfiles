# Why Claude ignored codemode

The tool itself reached Claude intact. Pi's `tools` and `rules` prompt sections did not, because the bridge sends Claude Code's preset in place of pi's prompt. Restoring pi's one-line codemode rule was not enough: Claude kept to bash until told outright when to use codemode, which `src/tool-guidance.ts` does.

## Why not `codemode.mode: "only"`

It applies to every model, and through the bridge:

- It hides every direct tool, `ask_user` and `orchestrate` included, leaving only codemode declared.
- Skills disappear from the prompt, because the bridge lists them only when `read` is served.
- `yield_turn` should stop ending turns: it relies on `terminate`, which codemode does not pass on (from the source, not run).
