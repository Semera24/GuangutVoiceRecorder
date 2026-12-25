# AI Batch Next-Next Recording

## Goal

Make AI Batch support the user's Claude workflow: each item is read clearly, followed by two spoken `Next` markers and about three seconds of silence, then split and saved as a separate clip.

## Approved design

- Keep the existing AI Batch workflow and local audio capture/splitting.
- Add a preset named `Next. Next. after each item`.
- The prompt will place `Next. Next.` after every item, including the last item, and request a three-second pause after each item/marker sequence.
- The splitter will accept repeated `Next` marker runs and remove the full run from the saved item audio.
- Add a three-second pause choice.
- Add a small test-batch size of 3 items so the user can verify Claude pronunciation and splitting before processing the full list.
- Preserve the existing review and MP3 export flow; no automatic destructive export or overwrite behavior is added.

## Non-goals

- Recreating Claude's voice engine or exporting audio from Claude's servers.
- Changing the existing manual, timed, or long-recording workflows.
