# Acting on the triage

Take the session's IDs, cwd, and session file from a fresh `scripts/agent-status --signals` run. Each action targets the session Eli named and never the current session. Leave Eli's focus where he put it: open tabs without focus.

herdr-core (`hc`) runs the terminals and keeps Horde's layout, which `hc-layout` edits. Only focus goes through Horde's CLI, `horde`.

- **Close:** `hc kill <terminal>`. Horde removes the pane of a terminal that ended.
- **Focus:** `horde do agent.focus --terminal <terminal>`.
- **Reply** (Eli's answer to a session's question or offer): `hc send <terminal> "<reply>"`.
- **Check on worker:** prompt the **orchestrator**, never the worker. The orchestrator messages its workers itself through `message-worker`. When the orchestrator is idle, run:
  ```bash
  hc send --if idle <orchestrator_terminal> "Worker <branch> (<repo>#<pr>) stopped <N> minutes ago and PR Watch did not tell you. Its last message: <one-line summary>. Check on it."
  ```
- **Resume** a closed session:
  1. Pick a new tab ID, `tb` followed by 32 hex characters (`tb$(uuidgen | tr -d - | tr A-F a-f)`), and run `hc run --bg --keep --no-parent --cwd <cwd> --label herdr.space=<space_id> --label herdr.tab=<tab_id> -- fish -lic 'pi --session <session-uuid>; exec fish -li'`. The login shell gives Pi the environment Horde's own tabs get. The new terminal is `address` in the reply.
  2. Run `hc-layout place <address> --space <space_id> --tab <tab_id>`, then `hc-layout rename-tab <tab_id> "<old tab label>"`. The tab appears in that space without taking focus.
  3. The resume is complete when `hc get <terminal>` has the label `dotfiles.pi_session` set to that same session file.
- **Close when done:** start a watcher, `hc run --bg --name done-<terminal> -- hc wait <terminal> --timeout 86400`, and end your turn. Its exit arrives as your next input once that session stops working; then confirm the result with `hc read <terminal> --lines 100`, `hc rm done-<terminal>`, and close the session. If the read shows a question or a failure, report it to Eli and leave it open.
