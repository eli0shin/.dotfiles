# Why Claude ignored codemode

Measured 2026-12-22 with Pi 1.11.0 and Claude Code 2.1.354.

In real sessions since codemode became available on 2026-12-02, Opus 5.5 used it almost only for browser tools: 39 of its 593 scripts called no MCP tool, against some 36,000 direct bash calls. GPT-6.3 Astra made 242 codemode calls and 35 direct bash calls.

The tool itself reached Claude intact: a captured request had codemode's full description. Pi's `tools` and `rules` prompt sections did not, because the bridge sends Claude Code's preset in place of pi's prompt. Restoring pi's one-line codemode rule was not enough; explicit guidance was.

## Runs

Three tasks (investigate, edit, analyse a JSONL file), three runs each, on a copy of `src/`. "Share" is codemode's part of all direct tool calls.

| Setup | Share | Seconds, all 9 runs | Output tokens |
| --- | ---: | ---: | ---: |
| Opus 5.6, bridge before the change | 0% | 114 | 13,363 |
| plus pi's codemode rule | 3% | 117 | 13,713 |
| plus explicit guidance (appended prompt) | 90% | 130 | 15,762 |
| `codemode.mode: "only"` | 100% | 127 | 14,936 |
| Opus 5.6, `src/tool-guidance.ts` | 89% | 131 | 15,505 |
| GPT-6.3 Astra, unchanged | 56% | 207 | 6,164 |

With `src/tool-guidance.ts`, three six-prompt Opus 5.6 sessions had a 79% share; one run per task gave 80% on Opus 5.5 and 90% on Fable 5.2. None of these runs used Python. The edits and reports in every setup were correct; the investigate answers were not checked.

On these small tasks codemode was not faster for Opus: turns were about the same, with slightly more time and output.

## Why not `codemode.mode: "only"`

It applies to every model, and through the bridge:

- It hides every direct tool, `ask_user` and `orchestrate` included, leaving only codemode declared.
- Skills disappear from the prompt, because the bridge lists them only when `read` is served.
- `yield_turn` should stop ending turns: it relies on `terminate`, which codemode does not pass on (from the source, not run).
