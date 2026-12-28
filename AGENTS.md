# Notes for contributors and coding agents

Keep `README.md` up to date when changing setup, tools or environment variables. Update the tool counts when adding or removing tools.

## Build and test

```bash
npm ci
npm run typecheck
npm run build
npm test
```

CI uses Node 24 and 26 and runs `npm ci --ignore-scripts`. Tests require `python3` on `PATH`. They use `stubFetch` in `test/support.ts` and need neither a live portal nor speech models.

## Layout

- `src/index.ts`: start-up, credentials, stdio transport
- `src/tools/`: the tool modules registered in `src/tools/index.ts`
- `src/chat-watch.ts`, `src/crm-mail-watch.ts`: subscriptions to chat messages and CRM e-mails; `src/index.ts` registers their tools separately
- `src/bitrix-client.ts`: the REST client; `src/kb-client.ts`: the client of the optional Knowledge Base
- `src/transcriber.ts`, `scripts/*.py`: call transcription
- `test/`: `node:test` suites

## What the code does not show

- Users install directly from `master`, so changes there reach users without a release.
- stdout belongs to the MCP protocol. Log with `console.error`.
- Register tools with `server.tool()`. Both read-only mode and tool notes wrap this method. `server.registerTool()` bypasses both.
- In `src/tools/index.ts`, add every tool that changes remote data to `READONLY_WRITER_TOOLS` and every Knowledge Base tool to `KB_TOOLS`. Otherwise read-only mode may expose a writer, or a valid notes file may prevent the server from starting.
- Do not rename a tool without need. Users name tools in their notes file, and the server does not start when a name there is unknown.
- Send Bitrix24 webhook requests through `BitrixClient`. Its queue spaces requests at least 500 ms apart. Use `KbClient` for the Knowledge Base.
- Nothing that belongs to one portal goes into the code: its rules go into the file named by `BITRIX24_TOOL_NOTES_FILE`, its vocabulary into the one named by `B24_SPEECH_VOCABULARY_FILE`.
- Transcribe recordings locally on the machine running the server. Never send audio to an external service. Keep recordings, transcripts and real portal data out of the repository, including tests.
