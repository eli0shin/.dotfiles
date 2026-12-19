# Meeting evidence

The `meetings` collector turns each new MacParakeet recording into **evidence**: what the meeting decided, who committed to what, ideas nobody committed to, and questions left open. Every item cites the transcript passages that show it. It writes only to the Workbench's `meetings/`. It sends nothing, and it never routes or acts on what it finds. The Chief of Staff relates the evidence to efforts, decisions and open questions.

## Files

- `meetings/<YYYY-MM-DD-HHMM>-<id8>.md`: one meeting's evidence, named for when the recording began (Eastern) and the start of its folder name. Read this one.
- `meetings/<same>.json`: the same evidence as data: `recording`, `items[]`, `unsupported[]`, `checks[]`, `results`, `speakers`, `invitees`, `revision`, `processed`, and `source`, the recording's directory. A **Stale** note is only in the `.md`.
- `meetings/ledger.json`: one entry per recording the collector has seen, keyed by the recording's folder name under MacParakeet's `meeting-recordings/` (not the manifest's meeting ID), each with a `state`:
  - `pending`: MacParakeet isn't done. `waiting_for` is `recording`, `transcript`, or `results`; the collector gives the generated summary and action items 30 minutes after the transcript, then works from the transcript alone.
  - `processed`: its evidence is in `artifact` and reflects the recording as it is now. A changed transcript or set of results produces a new `revision` of the same files, never a second artifact.
  - `queued`: ready, but behind the three a run processes.
  - `retrying`: the model saved no usable evidence; every run tries again, up to three attempts.
  - `failed`: three or more attempts failed. The collector keeps retrying, an hour later and then doubling up to a day (`retry_after`), until it succeeds or the recording changes.
  - `stalled`: no transcript a day after the recording began. What was said is unknown, not empty.

  An entry with `processed` but another state holds **stale** evidence: the recording changed (`stale_since`) after that revision was made, and no new revision has landed. Its artifact opens with a **Stale** note saying when it changed and why it isn't revised yet, and the evidence under it is the meeting as it read before. A `failed` or `stalled` entry without `processed` has an artifact that says nothing was read.

## Items

Each item has an `id` (`D1` decision, `C1` commitment, `T1` tentative idea, `Q1` open question), a one-sentence `statement`, its `passages` (speaker label, turn time, and the speaker's own words), `topics`, and `links` to Workbench files it is about (`changes/efforts.md#<effort heading>`, an action item in `.tickets/`, a note, or an earlier meeting's evidence).

- A **decision** is something the meeting settled. A proposal nobody settled is a **tentative idea**.
- A **commitment** has an `owner` and an `owner_status`:
  - `verified`: a cited turn is the owner's own, committing or accepting.
  - `assigned`: another speaker assigned it or volunteered the owner, and the owner's acceptance isn't in the transcript.
  - `ambiguous`: who owns it is unclear. `owner_note` says why, such as a generated owner no turn supports.

  The `owner` is only ever a name the transcript establishes: `Eli` for the `Me` speaker, the speaker label itself (`Others 1`, or a name MacParakeet labelled), or, for an owner who never speaks, a name a cited turn uses. An `owner_speaker` that no turn in the transcript has is dropped, and the owner is judged as one who never speaks. When the model names the person behind a label (`Others 2` is Pat, say, from the calendar), the owner stays the label and the guess is `owner_inferred`. An owner of Eli with a speaker other than `Me`, or the reverse, is `ambiguous`, and so is a non-speaking owner no cited turn names. A statement is the model's own sentence; its owner fields are what's checked.
- **Not supported by the transcript** lists generated claims, and the model's own items, that no passage shows. A MacParakeet owner or decision lands here when the transcript contradicts it.
- **Collector checks** lists each correction the collector made to the model's reading: a dropped passage, a downgraded owner, a dropped link.

The collector checks the evidence mechanically. It keeps a passage only when those words are in that speaker's turn. It drops an item with no passage, applies the owner rules above, and drops a link to a file or heading that doesn't exist. A passage proves who spoke under which label, and a label is only as good as MacParakeet's diarization: a room recording can merge people. Speaker names beyond `Me` come only from the transcript or calendar, and calendar invitees aren't identified speakers.

## Coverage

`covers through` is the time before which every recording has evidence or a final state. A recording with no artifact yet that is still pending, retrying or queued holds coverage at its start.

A recording that has an artifact but whose newest material isn't in it is a **gap** instead: stale evidence, or a `failed` or `stalled` artifact. Each run's result lists every gap in `gaps` (`source`, `state` `stale` or `failed`, `error`, `since`, and `through`, the time of the evidence that stands, or null), and `workbench-intel status` shows the collector as `partial` with each gap. Coverage doesn't move back for a gap, so check `gaps` before treating a meeting's evidence as current. A recording without final evidence (pending, queued, retrying, failed or stalled) is examined every run, however old; a processed one is watched for revisions for 30 days. The collector sees only recordings: a meeting nobody recorded is a gap it can't report. The daily update's calendar check finds those.

## How a run works

`run` reads the recordings itself. For each ready meeting, oldest first and at most three a run, it copies the transcript's turns, the generated results and the invitees' names into the run directory. Pi then reads those copies and the Workbench with `read_file`, `list_files` and `search_files`, and writes one JSON file into the run's `evidence/` with `write_file`. It has no other tool (`WORKBENCH_INTEL_TOOLS`, [COLLECTORS.md](../../COLLECTORS.md)). The model's text never reaches the Workbench unchecked: `run` validates the file and renders both artifacts.
