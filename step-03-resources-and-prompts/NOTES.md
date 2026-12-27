Live MCP URL: https://learn-mcp-step-03.sadia-mcp.workers.dev/mcp

# Step 03 notes

## What I built

The Step 02 notes server, now also exposing notes as MCP **resources** and offering one MCP **prompt**. It is built as the Cloudflare Worker `learn-mcp-step-03` with its own Workers KV namespace, `learn-mcp-step-03-notes`, bound as `NOTES`.

The server still has the four notes tools from Step 02:

- `list_notes`
- `get_note`
- `create_note`
- `delete_note`

It adds:

- A resource template `note://{id}` whose list callback returns every saved note as a resource (`name` and `title` are the note title, `mimeType` is `text/plain`).
- `resources/read` for `note://{id}`, which returns the note's raw text as `text/plain`. A missing or invalid note URI throws `ResourceNotFoundError`, which becomes a JSON-RPC `-32602` error.
- `notifications/resources/list_changed` after a successful `create_note` or `delete_note`, emitted with `handler.notify.resourcesChanged()`.
- One prompt, `summarize_notes`, with an optional `tag` argument. `prompts/get` returns a user message template that tells the model to use `list_notes`, `get_note`, or the `note://{id}` resources; the server does not compute the summary itself.

## The three MCP primitives and who controls each

| Primitive | What it is | Who decides to use it |
| --- | --- | --- |
| **Tool** | An action the model can call, with a typed input schema and a result. It may read or write data. | The **model** chooses when to call it, based on its name, description, and schema. |
| **Resource** | Read-only data at a fixed URI, such as `note://<id>`. | The **app or user** chooses which resources to attach or read. Resources are not automatically read by the model just because they are listed. |
| **Prompt** | A named message template with arguments that a person picks, often from a slash menu or prompt picker. | The **user** chooses it, and the host fetches its messages with `prompts/get`. |

In this server, the same note data is reachable all three ways: the model can call `get_note`, the user or app can attach `note://{id}`, and the user can pick `summarize_notes` to start a summary task.

## Why the list-changed notification only reaches open subscription streams on the same handler

The Worker creates one `createMcpHandler` instance at module scope. Each open `subscriptions/listen` request registers a listener on that handler instance's change-event bus, and the client asks for the `resourcesListChanged` filter. When a tool calls `handler.notify.resourcesChanged()`, the handler publishes a change event only to the `subscriptions/listen` streams currently open on that same handler instance (the same Worker isolate).

That means the notification is **isolate-local and best-effort**:

- A client must already have an open `subscriptions/listen` stream on the same handler instance to receive it.
- A request served by a different Worker isolate or a different handler instance cannot notify a stream held by this one.
- A client that is not listening, or that reconnects later, receives nothing.
- Restarting `npm run dev` starts a new local handler instance, so old streams are gone too.

This is fine for Step 03 because the notification is only a freshness hint, not data and not durable state. Clients can always call `resources/list` or the notes tools to get the current notes. A miss only means the client's cached list might be stale until it refreshes; the notes themselves are still safely stored in KV. More advanced real-time/per-user delivery belongs in later steps with Durable Objects.

## Watching the notification locally with two curl commands

Start the local server from `step-03-resources-and-prompts/`:

```powershell
npm run dev
```

Use the URL `cf dev` prints (in this environment it was `http://localhost:5173/mcp`, not 8787).

**Terminal 1 — hold a `subscriptions/listen` stream open.** This keeps printing events until you stop it with Ctrl+C:

```powershell
curl.exe -sS -N -X POST http://localhost:5173/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: subscriptions/listen" -d '{"jsonrpc":"2.0","id":40,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The stream first receives the acknowledgement:

```json
{"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/subscriptionId":40}}}
```

**Terminal 2 — create a note while Terminal 1 is still open:**

```powershell
curl.exe -sS -X POST http://localhost:5173/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: tools/call" -H "Mcp-Name: create_note" -d '{"jsonrpc":"2.0","id":41,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Notification check","text":"Created while the SSE listener was open."},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

Terminal 1 then prints a second event:

```json
{"jsonrpc":"2.0","method":"notifications/resources/list_changed","params":{"_meta":{"io.modelcontextprotocol/subscriptionId":40}}}
```

The same notification is sent after `delete_note` deletes an existing note.

## Why MCP prompts are rarely used today, and how skills differ

MCP prompts are still in the 2026-07-28 spec and are not deprecated, but they have mostly fallen out of use. A prompt is a named message template that a person has to pick explicitly, usually through a slash menu or prompt picker. Many clients do not surface prompts, or surface them differently, and the model does not decide on its own to load a prompt. That makes prompts a weak fit for reusable procedures that should work everywhere.

A **skill served over MCP** (Step 10, read from a `skill://` resource) is different:

- **Who picks it:** a prompt is picked by the user from a menu. A skill is discovered and loaded by the model or agent when it decides the task needs that procedure, or by the host's skill mechanism.
- **When it loads:** a prompt is fetched with `prompts/get` at the moment the user selects it, and returns messages for that one conversation start. A skill is read on demand through `resources/read` when its instructions are relevant, so it can be reused during a task without the user remembering to invoke it.
- **Why it works better across clients:** skills travel as standard resources and instructions in the model's context, rather than depending on a client-specific prompt menu. Fewer UI assumptions means a reusable procedure works more consistently across Claude, ChatGPT, and other hosts.

For this step, `summarize_notes` stays as a small prompt because the goal is to learn the prompt primitive. The reusable procedure it describes ("how to summarize notes well") is a good candidate to become a skill in Step 10. Also note that the build prompt and the practice questions call the optional argument `tag` in the server and `topic` in one practice scenario; the server API here uses `tag`.

## Tool, resource, or prompt? Feature review

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | **Tool** | The model needs to discover note IDs at runtime when the user asks what notes exist or before reading one. It takes pagination arguments (`limit`, `cursor`) and returns summaries. It stays a tool for portability even though `resources/list` also lists notes. |
| `get_note` | **Tool** | The model chooses a note ID mid-conversation and reads its full contents. The same data is also exposed as `note://{id}` for the user or app to attach; keeping the tool gives a reliable route when a client does not show resources. |
| `create_note` | **Tool** | It writes data, has side effects, and the model calls it when the user asks to save something. It validates input and returns the created note. It is not read-only, so it does not belong as a resource. |
| `delete_note` | **Tool** | It is a destructive write the model should call only on an explicit user request. It carries `destructiveHint: true`; server-enforced confirmation comes in Step 16. |
| `note://{id}` resource and template | **Resource** | A note's text is read-only data at a stable URI that the app or user chooses to attach. Reading it changes nothing. The template covers any note ID without needing every note to be listed. |
| `summarize_notes` | **Prompt** | It is a reusable message template the user picks to start a task, with an optional `tag` argument. It returns messages, not a computed answer; the model then uses the notes tools or resources. |
| List-changed notification | **Not a primitive** | It is a protocol notification/hint that a resource list changed, delivered only to open `subscriptions/listen` streams on the same handler. |

**Suggested moves:** none are required for Step 03. The one natural future change is moving the summary procedure from the `summarize_notes` prompt into a skill in Step 10, because skills are loaded by the model when relevant and work more consistently across clients. Keeping both the notes tools and the `note://{id}` resources is intentional: the tools work in every client, while the resource gives the user or app an attachable, read-only copy of the note text.

## How to run and test locally

Run commands from `step-03-resources-and-prompts/`:

```powershell
npm install
npm run typecheck
npm test
npm run dev
```

Results so far:

- `npm run typecheck` passed (`cf workers types && tsc`).
- `npm test` passed: 13 tests. They cover the four notes tools, pagination, concurrent writes, resources list/read and missing-resource `-32602`, `prompts/list`/`prompts/get` with and without `tag`, advertised `listChanged` capabilities, and an open `subscriptions/listen` stream receiving `notifications/resources/list_changed` after create and delete.
- Local curl check: the listener received `notifications/resources/list_changed` after `create_note`, as shown above.

## Deployment

```powershell
npm run deploy
```

- Deployed Worker: `learn-mcp-step-03`
- Deployed MCP URL: `https://learn-mcp-step-03.sadia-mcp.workers.dev/mcp`
- Current Version ID: `41b2ed2f-a763-44b9-a03c-73ac12e409a6`
- Live check after deploy: `server/discover` advertises tools, resources and prompts (all with `listChanged: true`); `prompts/list` returns `summarize_notes`; `resources/list` returns an empty list on the fresh Step 03 KV namespace.

## Client testing

Tested against the live URL `https://learn-mcp-step-03.sadia-mcp.workers.dev/mcp`.

- **Claude (custom connector, also visible in Claude Code as `Sadia-mcp MCP3`)**: the four notes tools appeared and worked. Notes created in Claude were stored in the Step 03 KV namespace and came back from `list_notes` and `get_note` in later requests. Claude also showed how much control the model has over tools: it once created and saved an unwanted note titled "Famous malls in Karachi" on its own, which proved the server stores exactly what the model sends and that prompts/instructions must say when not to write.
- **ChatGPT (custom MCP server)**: tested with the same live URL. The notes tools worked; the ChatGPT connector view is tool-focused and did not surface the prompt/resource picker, so MCP Inspector was used for prompt and resource evidence.
- **Prompts and resources**: asking Claude in chat to list prompts or resources only searched its tools and returned the four notes tools, because the model is not given `prompts/list` or `resources/list` tools; clients handle prompts and resources for the user. I verified them with MCP Inspector and raw requests:
  - `prompts/list` returned `summarize_notes` with the optional `tag` argument.
  - `prompts/get` with `tag=discount` returned the user message template telling the model to use `list_notes`, `get_note`, or `note://{id}` and keep the summary concise.
  - `resources/list` returned both saved notes as `note://<id>` resources.
  - `resources/read` on `note://fcc77f33-b3a6-4715-a3ea-49960900f887` returned the exact Al-Noor Traders note text as `text/plain`.
  - Pasting the `summarize_notes` message into Claude made the model call `list_notes` and `get_note` and summarize the stored notes, which shows the prompt is a message template the model acts on, not a search inside the server.
- **Screenshots**: `claude.png` and `chatgpt.png` for client tool use, plus `inspector-prompts.png` and `inspector-resources.png` for the prompt and resource checks in MCP Inspector.

## Practice questions

Practice: (fill in your answers here, for example `1 D, 2 A, ...`)

## Reflection

- What I learned: This step made the three MCP primitives click for me. A tool is something the model decides to call; a resource is read-only data that the user or app attaches by URI; and a prompt is just a message template a person picks, not a search or an answer from the server. I also learned that a resource list-changed notification is only a best-effort hint delivered to open subscription streams on the same handler, and that the notes themselves stay safe in KV even if a notification is missed. Finally, I learned to verify the server directly with tests, curl, and MCP Inspector instead of judging it only by one chat client's UI.
- What was hard and how I got past it: Several things confused me at first. A "note not found" error happened because I copied the note ID with the period at the end of the text summary; I realised the ID itself was clean and started using `structuredContent.note.id`, and we removed the period from the `create_note` message. In MCP Inspector, running `summarize_notes` only showed a prompt message, and pasting it into a browser search bar did nothing; I understood that Inspector has no model to execute the prompt, so the model must receive that message in a chat client and then call `list_notes` / `get_note`. Claude also created an unwanted note ("Famous malls in Karachi") by itself, which taught me that the model chooses when to call `create_note` and that clear instructions and tool descriptions matter. The connector `Sadia-mcp MCP3` in Claude Code showed the tools but its chat could not list prompts or resources, so I verified them with MCP Inspector and raw `prompts/list`, `prompts/get`, `resources/list`, and `resources/read` requests and recorded this client limitation.
- What I will learn next on my own: I want to explore how to write tighter tool descriptions and prompts that stop a model from creating unrequested data, and how different MCP clients surface prompts and resources in their menus or attach pickers. I also want to get more comfortable using MCP Inspector's UI, TUI, and CLI on my own when a client hides a feature.
