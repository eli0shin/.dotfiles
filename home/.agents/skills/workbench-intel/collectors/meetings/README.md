# Meeting evidence

The `meetings` collector turns each new MacParakeet recording into **evidence**: what the meeting decided, who committed to what, ideas nobody committed to, and questions left open. Every item cites the transcript passages that show it. It writes only to the Workbench's `meetings/`. It sends nothing, and it never routes or acts on what it finds. The Chief of Staff relates the evidence to efforts, decisions and open questions.

## Files

- `meetings/<YYYY-MM-DD-HHMM>-<id8>.md`: one meeting's evidence, named for when the recording began (Eastern) and the start of its folder name. Read this one.
- `meetings/<same>.json`: the same evidence as data: `recording`, `items[]`, `unsupported[]`, `checks[]`, `results`, `revision`, `processed`, and `source`, the recording's directory.
- `meetings/ledger.json`: one entry per recording the collector has seen, keyed by the recording's folder name under MacParakeet's `meeting-recordings/` (not the manifest's meeting ID), each with a `state`:
  - `pending`: MacParakeet isn't done. `waiting_for` is `recording`, `transcript`, or `results`; the collector gives the generated summary and action items 30 minutes after the transcript, then works from the transcript alone.
  - `processed`: its evidence is in `artifact`. A changed transcript or set of results produces a new `revision` of the same files, never a second artifact.
  - `retrying`: the model saved no usable evidence; the next run tries again, up to three attempts.
  - `failed`: three attempts failed. The artifact says so; read the transcript yourself.
  - `stalled`: no transcript a day after the recording began. The artifact says so. What was said is unknown, not empty.

## Items

Each item has an `id` (`D1` decision, `C1` commitment, `T1` tentative idea, `Q1` open question), a one-sentence `statement`, its `passages` (speaker label, turn time, and the speaker's own words), `topics`, and `links` to Workbench files it is about (`changes/efforts.md#<effort heading>`, an action item in `.tickets/`, a note, or an earlier meeting's evidence).

- A **decision** is something the meeting settled. A proposal nobody settled is a **tentative idea**.
- A **commitment** has an `owner` and an `owner_status`:
  - `verified`: a cited turn is the owner's own, committing or accepting. `Me` is Eli, so an owner of Eli with a speaker other than `Me`, or the reverse, is `ambiguous`.
  - `assigned`: another speaker assigned it or volunteered the owner, and the owner's acceptance isn't in the transcript.
  - `ambiguous`: who owns it is unclear. `owner_note` says why, such as a generated owner no turn supports.
- **Not supported by the transcript** lists generated claims, and the model's own items, that no passage shows. A MacParakeet owner or decision lands here when the transcript contradicts it.
- **Collector checks** lists each correction the collector made to the model's reading: a dropped passage, a downgraded owner, a dropped link.

The collector checks the evidence mechanically. It keeps a passage only when those words are in that speaker's turn. It drops an item with no passage, downgrades `verified` to `ambiguous` without a passage from the owner, and drops a link to a file or heading that doesn't exist. A passage proves who spoke under which label, and a label is only as good as MacParakeet's diarization: a room recording can merge people. Speaker names beyond `Me` come only from the transcript or calendar, and calendar invitees aren't identified speakers.

## Coverage

`covers through` is the time before which every recording has evidence or a final state. A recording with no evidence yet that is still pending, retrying, or queued behind the three a run processes holds coverage at its start. A revisit of one whose evidence already landed doesn't: the earlier evidence stands until the revision lands. The collector sees only recordings: a meeting nobody recorded is a gap it can't report. The daily update's calendar check finds those.

## How a run works

`run` reads the recordings itself. For each ready meeting, oldest first and at most three a run, it copies the transcript's turns, the generated results and the invitees' names into the run directory. Pi then reads those copies and the Workbench with `read_file`, `list_files` and `search_files`, and writes one JSON file into the run's `evidence/` with `write_file`. It has no other tool (`WORKBENCH_INTEL_TOOLS`, [COLLECTORS.md](../../COLLECTORS.md)). The model's text never reaches the Workbench unchecked: `run` validates the file and renders both artifacts.
