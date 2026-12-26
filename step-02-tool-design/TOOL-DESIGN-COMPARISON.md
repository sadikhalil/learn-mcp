# Bad vs. good tool design: `manage` vs. `create_note`

The bad example lives in [`src/bad-create-note.ts`](src/bad-create-note.ts). It is not imported by the server, so it is only a comparison exercise.

| | Bad: `manage` | Good: `create_note` |
| --- | --- | --- |
| Name | Vague; could mean list, get, create or delete | Says exactly what the tool does and matches the user's words ("create a note") |
| Description | None | Says when to use it and what it returns |
| Input schema | One optional `data` field of any shape | Required `title` and `text`, with clear descriptions and length limits |
| Output | None declared; a loose text blob | Declared `outputSchema` plus a short text summary |
| Annotations | None | Clearly marks a non-read-only, non-destructive write |
| Failure behaviour | Accepts almost anything, then has to guess | Rejects bad calls at the schema boundary with a recoverable message |

## Why the good version is picked and called correctly more often

1. **The name is a search key.** Clients such as claude.ai load tools on demand by searching names and descriptions for the user's words. A request like "Save a note that Ali wants a price list" matches `create_note`; `manage` gives the search nothing specific to match, so the tool may never be shown to the model at all.

2. **The description tells the model when to use it.** `create_note` says it is for adding, writing, saving or creating a note. With no description, the model has to infer `manage`'s purpose from its name, and may choose it for the wrong job or avoid it when it is the right tool.

3. **The schema tells the model what to send.** `create_note` advertises exactly two required fields, `title` and `text`, with limits. `manage` only advertises an optional `data` field, so the model has to invent a payload shape. Even if it guesses right, the extra fields are stripped or the call fails later; with `create_note`, the model sees the right fields before calling and invalid input is refused immediately with a message it can fix.

4. **Output schema and annotations tell the host what to expect.** `create_note` declares the shape of its result and says it is a write tool, so the host can display the result reliably and make a sensible permission choice. `manage` declares neither, so the host cannot tell whether it is safe, what it returns, or whether retrying is sensible.

5. **Granularity keeps intent clear.** One tool for one job gives the model an obvious choice. A single vague `manage` name invites wrong-tool calls and forces the handler to guess which action the user meant. When in doubt, split tools by job and let each schema and set of annotations describe that job.

In short, the good design gives both the **client's tool search** and the **model** the words, fields and result shape they need. The bad design hides all of that, so the same request is more likely to miss the tool, pick the wrong one, or send arguments the server cannot use.
