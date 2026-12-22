# Meeting evidence

The `meetings` collector turns each new meeting recording, from MacParakeet or Hex, into **evidence**: what the meeting decided, who committed to what, ideas nobody committed to, and questions left open. Every item cites the transcript passages that show it. It writes only to the Workbench's `meetings/`. It sends nothing, and it never routes or acts on what it finds. The Chief of Staff relates the evidence to efforts, decisions and open questions.

## Files

- `meetings/<YYYY-MM-DD-HHMM>-<id8>.md`: one meeting's evidence. A MacParakeet recording's is named for its `createdAt` (Eastern), which is when it ended, and the start of its folder name; a Hex recording's is `<YYYY-MM-DD-HHMM>-hex.md`, named for when it began (Eastern). Read this one.
- `meetings/<same>.json`: the same evidence as data: `recording`, `items[]`, `unsupported[]`, `checks[]`, `results`, `speakers`, `invitees`, `revision`, `processed`, `source` (the recording's directory, or Hex's export file), `recorder` (`hex`; absent for MacParakeet), and `also_recorded`, the other app's recordings of the same meeting (below). A **Stale** note is only in the `.md`.
- `meetings/ledger.json`: one entry per recording the collector has seen, each with a `state`. A MacParakeet recording is keyed by its folder name under MacParakeet's `meeting-recordings/` (not the manifest's meeting ID). A Hex recording is keyed `hex-<start minute in UTC>`, such as `hex-2026-12-21T1950Z`, so a re-export under a new title is the same recording. `unread` names a recorder whose recordings couldn't be read (Coverage).
  - `pending`: the recorder isn't done. `waiting_for` is `recording`, `transcript`, or `results`; the collector gives MacParakeet's generated summary and action items 30 minutes after the transcript, then works from the transcript alone. A Hex export never waits for `results`: it is processed as soon as Hex writes it, from its notes when it has them and from the transcript otherwise. `macparakeet`: a Hex export waiting up to an hour for MacParakeet's recording of the same meeting, which it does only while that recording is in progress or waiting for its transcript or results.
  - `processed`: its evidence is in `artifact` and reflects the recording as it is now. A changed transcript or set of results produces a new `revision` of the same files, never a second artifact.
  - `queued`: ready, but behind the three a run processes.
  - `retrying`: the model saved no usable evidence; every run tries again, up to three attempts.
  - `failed`: three or more attempts failed. The collector keeps retrying, an hour later and then doubling up to a day (`retry_after`), until it succeeds or the recording changes.
  - `stalled`: no transcript a day after the recording began. What was said is unknown, not empty. A Hex recording in Hex's own store with no export stalls the same way.
  - `duplicate`: the other app's recording of a meeting whose evidence is in `same_as`'s artifact. It has no artifact of its own and is never processed, so the meeting's commitments appear once (a failed or stalled artifact it had is removed when it joins); it is watched as long as that recording is; `transcript` is its file, which that artifact names under **Also recorded by**.

  An entry with `processed` but another state holds **stale** evidence: the recording changed (`stale_since`) after that revision was made, and no new revision has landed. Its artifact opens with a **Stale** note saying when it changed and why it isn't revised yet, and the evidence under it is the meeting as it read before. A `failed` or `stalled` entry without `processed` has an artifact that says nothing was read.

## Two recorders

MacParakeet keeps each recording in a folder with a manifest, a transcript (`meeting.md`) and generated results. Hex writes one Markdown export per meeting to `~/Documents/Hex Meetings` (or the `meetings.output_folder` in Hex's settings) when the recording stops. With summaries on, Hex writes its `<!-- hex:notes -->` summary into the export within seconds; many exports have none. Notes Hex adds later, such as a summary regenerated in Hex, make a new revision. The collector reads the export's `Date` line in the Mac's local time, and also checks Hex's own store (`~/Library/Application Support/hex/meetings`) for recordings that never got an export.

The speaker labels differ. MacParakeet labels Eli `Me` and tells other speakers apart (`Others 1`, `Others 2`). Hex labels Eli's microphone `You` and all other audio `Them`, one label for everyone else on the call. Passages cite the labels as written, so a Hex item cites `You` or `Them`.

**One meeting, two recordings.** A Hex and a MacParakeet recording that overlap by at least half the shorter one, and by at least five minutes, are the same meeting, and only one is processed. Hex records until it is stopped, so a short clip MacParakeet made as a Hex recording wrapped up is a meeting of its own, even when it lies inside Hex's recording. A recording that already has evidence keeps it, and the other joins it whatever state it is in. Otherwise MacParakeet's is processed, since it tells the speakers apart, and a Hex export waits up to an hour for a MacParakeet recording of the same meeting that isn't done yet (still recording, or waiting for its transcript or results) before it is processed on its own. With no such recording, it doesn't wait. The other recording becomes a `duplicate`: the evidence names it under **Also recorded by**, so a reader can check its transcript, and it never yields a second artifact, item or notice.

## Items

Each item has an `id` (`D1` decision, `C1` commitment, `T1` tentative idea, `Q1` open question), a one-sentence `statement`, its `passages` (speaker label, turn time, and the speaker's own words), `topics`, and `links` to Workbench files it is about (`changes/efforts.md#<effort heading>`, an action item in `.tickets/`, a note, or an earlier meeting's evidence).

- A **decision** is something the meeting settled. A proposal nobody settled is a **tentative idea**.
- A **commitment** has an `owner` and an `owner_status`:
  - `verified`: a cited turn is the owner's own, committing or accepting.
  - `assigned`: another speaker assigned it or volunteered the owner, and the owner's acceptance isn't in the transcript.
  - `ambiguous`: who owns it is unclear. `owner_note` says why, such as a generated owner no turn supports.

  The `owner` is only ever a name the transcript establishes: `Eli` for the `Me` speaker (Hex: `You`), the speaker label itself (`Others 1`, or a name MacParakeet labelled), or, for an owner who never speaks, a name a cited turn uses. An `owner_speaker` that no turn in the transcript has is dropped, and the owner is judged as one who never speaks. When the model names the person behind a label (`Others 2` is Pat, say, from the calendar), the owner stays the label and the guess is `owner_inferred`. An owner of Eli with a speaker other than `Me` (Hex: `You`), or the reverse, is `ambiguous`, and so is a non-speaking owner no cited turn names. A statement is the model's own sentence; its owner fields are what's checked.
- **Not supported by the transcript** lists generated claims, and the model's own items, that no passage shows. A MacParakeet owner or decision lands here when the transcript contradicts it.
- **Collector checks** lists each correction the collector made to the model's reading: a dropped passage, a downgraded owner, a dropped link.

The collector checks the evidence mechanically. It keeps a passage only when those words are in that speaker's turn. It drops an item with no passage, applies the owner rules above, and drops a link to a file or heading that doesn't exist. A passage proves who spoke under which label, and a label is only as good as the recorder's diarization: a room recording can merge people, and Hex's `Them` is everyone else by design. Speaker names beyond `Me` and `You` come only from the transcript or calendar, and calendar invitees aren't identified speakers.

## Coverage

`covers through` is the time before which every recording has evidence or a final state. A recording with no artifact yet that is still pending, retrying or queued holds coverage at its start.

A recording that has an artifact but whose newest material isn't in it is a **gap** instead: stale evidence, or a `failed` or `stalled` artifact. Each run's result lists every gap in `gaps` (`source`, `state` `stale` or `failed`, `error`, `since`, and `through`, the time of the evidence that stands, or null), and `workbench-intel status` shows the collector as `partial` with each gap. Coverage doesn't move back for a gap, so check `gaps` before treating a meeting's evidence as current. A recording without final evidence (pending, queued, retrying, failed or stalled) is examined every run, however old; a processed or duplicate one is watched for revisions for 30 days. Every run reads every recording since the ledger's `since` (at most 30 days back), whatever the last coverage, so a recording that surfaces late, such as a Hex export, is still collected.

A recorder whose recordings can't be read is a `failed` gap of its own (`Hex recordings` or `MacParakeet recordings`), with `through` the coverage before it failed, while the other recorder's evidence lands. Its recordings keep their ledger entries until it can be read again. For Hex this is most often macOS refusing the scheduled run access to `~/Documents`: grant the Python that runs `workbench-intel` access in System Settings > Privacy & Security > Files and Folders (or Full Disk Access). A run that can read neither fails. The collector sees only recordings: a meeting nobody recorded is a gap it can't report. The daily update's calendar check finds those.

## How a run works

`run` reads the recordings itself, from both recorders. For each ready meeting, oldest first and at most three a run, it copies the transcript's turns, the generated results and the invitees' names into the run directory. Pi then reads those copies and the Workbench with `read_file`, `list_files` and `search_files`, and writes one JSON file into the run's `evidence/` with `write_file`. It has no other tool (`WORKBENCH_INTEL_TOOLS`, [COLLECTORS.md](../../COLLECTORS.md)). The model's text never reaches the Workbench unchecked: `run` validates the file and renders both artifacts.
