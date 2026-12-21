---
name: search-meetings
description: Search local meeting transcripts, summaries, action items, decisions, attendees, and calendar metadata. Use whenever the user refers to a meeting or asks about past discussions, decisions, commitments, follow-ups, or action items.
---

# Search meetings

Meetings come from two recorders. Search both with `fd`, `rg`, and file reads as the question requires, and treat a meeting found in either as a meeting.

## MacParakeet

`~/Library/Application Support/MacParakeet/meeting-recordings/`, one directory per recording:

- `prompt-results/*Summary.md` — summary, decisions, and open questions
- `prompt-results/*Action Items & Decisions.md` — commitments and follow-ups
- `meeting.md` — dated transcript with speaker labels: `Me` is Eli, `Others 1`, `Others 2` and so on are everyone else
- `meeting-recording-metadata.json` — calendar title, organizer, attendees, and capture details

The `createdAt` frontmatter in `meeting.md` is when the recording ended; `durationMs` reaches back to its start. For date queries such as today, this week, or last week, filter on `createdAt` using local calendar boundaries. A recent recording can have metadata and audio before its transcript and prompt results exist.

## Hex

`~/Documents/Hex Meetings/`, unless Hex's `meetings.output_folder` in `~/Library/Application Support/hex/settings.json` names another folder. One Markdown export per meeting, `<YYYY-MM-DD HHMM> <title>.md`, named for when it began in the Mac's local time:

- the `Date`, `Duration`, `App` and `Attendees` lines under the title. `Date` is local wall-clock time with no zone, and attendees are calendar invitees.
- an optional `<!-- hex:notes -->` block — the generated summary
- `## Transcript` — turns as `**You** · 00:39` then the words. `You` is Eli's microphone, so it is Eli; `Them` is everyone else from the call audio, merged into one label, so a `Them` turn can be anyone else on the call.

Hex writes the export when the meeting ends and can add its notes later. A call Hex couldn't match to the calendar is titled by app and time, such as `Zoom call — 2:50 PM`.

## Reading a meeting

Start with summaries, action items and notes, then inspect transcripts when more context or verification is useful. Use calendar metadata for attendee claims, and distinguish calendar attendees from identified speakers.

Both apps can record the same call. Two recordings whose times overlap, usually with the same title, are one meeting: count it once, and its commitments once. Prefer MacParakeet's transcript for who said what, since it tells the other speakers apart, and read Hex's for anything MacParakeet's missed.
