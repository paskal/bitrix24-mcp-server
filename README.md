# Bitrix24 MCP Server

An MCP (Model Context Protocol) server that exposes Bitrix24 REST API to AI assistants. Provides 54 tools for managing tasks, CRM entities, call recordings (incl. local transcription), users, workgroups, and Knowledge Base articles via Bitrix24's inbound webhook API.

## Setup

You need Node.js 20 or newer and a Bitrix24 portal where you may create an inbound webhook.

In Bitrix24 the server does everything as the user who creates the webhook. Messages, comments and tasks appear under that person's name, and the assistant sees what that person may see. The optional Knowledge Base has a token of its own.

### 1. Create a webhook

In Bitrix24 open **Developer resources → Common use cases → Other → Inbound webhook** (**Разработчикам → Готовые сценарии → Другое → Входящий вебхук**). If the item is missing, an administrator has to allow you to create webhooks. Select only the permissions you need:

| To work with | Select |
|---|---|
| tasks, checklists, stages | `task` |
| comments on tasks | `task`, `im` |
| files attached to tasks | `task`, `disk` |
| images shown in the task's chat | `task`, `im`, `disk` |
| chats | `im` |
| files in chats | `im`, `disk` |
| deals, leads, contacts, activities, timeline notes | `crm` |
| names of files in e-mails and other activities | `crm`, `disk` |
| call statistics | `telephony` |
| call transcription | `telephony`, `disk`; `crm` adds who took the call and its direction |
| people | `user` |
| workgroups and projects | `sonet_group` |

Copy the URL, which looks like `https://your-domain.bitrix24.com/rest/USER_ID/SECRET/`. It is a password: anyone who has it can use the portal as that user.

### 2. Connect it, read-only at first

For Claude Code, open a terminal in the project where you want to use Bitrix24. This command waits for you to paste the URL and press Enter, and keeps it out of your shell history:

```bash
read -rs BITRIX24_WEBHOOK_URL
```

Then connect the server:

```bash
claude mcp add bitrix24 --env BITRIX24_WEBHOOK_URL="$BITRIX24_WEBHOOK_URL" READONLY_MODE=1 -- npx -y github:paskal/bitrix24-mcp-server
```

Other MCP clients take the same command in their configuration file:

```json
{
  "mcpServers": {
    "bitrix24": {
      "command": "npx",
      "args": ["-y", "github:paskal/bitrix24-mcp-server"],
      "env": {
        "BITRIX24_WEBHOOK_URL": "https://your-domain.bitrix24.com/rest/USER_ID/SECRET/",
        "READONLY_MODE": "1"
      }
    }
  }
}
```

Do not commit the URL. In a `.mcp.json` shared through a repository, write `"${BITRIX24_WEBHOOK_URL}"` and set the variable in your own environment.

`npx` takes the current version of this repository and builds it, so it needs Git, and with npm 12 also the option `--allow-git=root` after `-y`. If your npm configuration sets `ignore-scripts=true`, add `--ignore-scripts=false` there as well, because the build is skipped otherwise; after a failed attempt, delete `~/.npm/_npx` first.

### 3. Check it

Start a new session and ask the assistant for something you granted, such as one of your tasks, deals or chats. An answer, even an empty list, means that the webhook works; the server itself starts with a wrong URL too.

### 4. Allow changes

`READONLY_MODE=1` leaves only the 31 tools that read, or 34 with the Knowledge Base. Without it the assistant has all 50, or 54, and can send messages, edit tasks, delete comments and upload files from your computer. Remove the variable when you want that, and keep your client's confirmation of each tool call on until you trust the result.

## Tools

### Tasks (9)
- `bitrix24_task_list` — list and filter tasks by status, assignee, project, etc.
- `bitrix24_task_get` — get a single task with full details
- `bitrix24_task_create` — create a task with title, description, assignee, deadline, priority, tags
- `bitrix24_task_update` — update any task field
- `bitrix24_task_complete` — mark a task as completed
- `bitrix24_task_start` — set task status to "in progress"
- `bitrix24_task_defer` — defer a task
- `bitrix24_task_attach_file` — attach local files to a task
- `bitrix24_task_post_image` — post local images into the task's chat, each as a separate message with a preview

### Task Comments (4)
- `bitrix24_task_comment_list` — list comments on a task
- `bitrix24_task_comment_add` — add a comment (supports BBCode and @mentions)
- `bitrix24_task_comment_update` / `bitrix24_task_comment_delete` — edit or delete a comment

### Task Checklists (3)
- `bitrix24_task_checklist_list` — list checklist items
- `bitrix24_task_checklist_add` — add a checklist item
- `bitrix24_task_checklist_complete` — mark a checklist item as done

### Kanban Stages (2)
- `bitrix24_task_stages_list` — list Kanban stages for a project
- `bitrix24_task_stage_move` — move a task to a different stage

### CRM (9)
- `bitrix24_crm_deal_list` / `bitrix24_crm_deal_get` — deals
- `bitrix24_crm_contact_list` / `bitrix24_crm_contact_get` — contacts
- `bitrix24_crm_lead_list` / `bitrix24_crm_lead_get` — leads
- `bitrix24_crm_activity_list` — timeline activities (calls/emails/SMS) bound to a lead/deal, including those kept on the other one; call log with direction, duration, recording files
- `bitrix24_voximplant_statistic_get` — telephony call stats (duration, in/out, recording file id, transcript status)
- `bitrix24_crm_timeline_comment_list` — manual timeline comments (manager notes)

> Note: Bitrix's own call **transcripts** and **BitrixGPT call scoring** are UI-only CoPilot features — not exposed by any Bitrix24 REST method (verified against all ~1170 webhook methods), so no tool can read or trigger them. Instead we download the recording and transcribe it ourselves — see below.

### Call transcription (5)
Transcription and note-saving are **separate** — transcribe never writes to Bitrix, so you can get a transcript (and label it) without committing anything. **Three quality/speed tiers**, all decoding the audio **locally** (it never leaves the machine):

| Tier | Tool | Models | Speed | Output |
|---|---|---|---|---|
| **fast** | `bitrix24_call_transcribe_fast` | GigaAM v2 only | ~5× real-time, fastest | raw lowercase, no punctuation, no speaker labels |
| **default** | `bitrix24_call_transcribe` | Whisper large-v3 | slower | punctuated, readable, raw segments (no speaker labels) |
| **max** | `bitrix24_call_transcribe_max` | GigaAM + Whisper + pyannote | slowest (3 models) | both transcripts + speaker-tagged turns to reconcile |

Pick by need: **fast** for the quick gist (cheap, never hallucinates, but rough), **default** for a readable single transcript, **max** for the best possible (dual transcript + diarization the caller reconciles).

- `bitrix24_call_transcribe_fast` — **fast tier.** Single model, **GigaAM v2** (Russian-native RNNT): ~5× real-time on CPU, never hallucinates, gets domain terms right. Raw lowercase / minimal punctuation / no speaker labels. Returns `{text, engine, responsibleId, direction}`. Names are respelled as `B24_SPEECH_VOCABULARY_FILE` says, if set. **Requires** a light Python env (gigaam + soundfile + torch) at `B24_FAST_PYTHON`; if missing → `error_type: missing_deps`.
- `bitrix24_call_transcribe` — **default tier.** Transcribe a call recording **locally and fully offline**. Whisper large-v3, auto-bootstrapping venv, no token. Substitutes for Bitrix's UI-only transcription. Returns **raw, unlabelled** `{text, segments, responsibleId, direction}`. Speaker labelling is the calling model's call (it gets the manager via `responsibleId` and the client's name from the lead).
- `bitrix24_call_transcribe_max` — **max tier.** The highest-quality pipeline: **GigaAM v2** (RU-native, never hallucinates) + **Whisper large-v3** (`condition_on_previous_text=False` + the hotwords of `B24_SPEECH_VOCABULARY_FILE`, for punctuation/proper-nouns) + **pyannote diarization** (speaker turns). Returns **both transcripts + speaker-tagged segments** (`{whisper_text, gigaam_text, segments, speakers, reconcile_hint}`) for the calling model to reconcile into one clean transcript. Names are respelled as `B24_SPEECH_VOCABULARY_FILE` says, if set. **Requires** a heavy Python env at `B24_MAX_PYTHON` (faster-whisper + gigaam + pyannote.audio + torch) and an HF token (`HF_TOKEN`/`B24_HF_TOKEN`) whose account accepted the pyannote gated models. Missing any of that → a clear `error_type` (`missing_hf_token` / `missing_deps` / `model_not_approved`) telling you exactly what to fix. See [Call transcription setup](#call-transcription-local--private).
- `bitrix24_crm_timeline_note_get` — read the «заметка» on a timeline item (returns text or null). Check before saving.
- `bitrix24_crm_timeline_note_save` — save the note on a timeline item (e.g. a call), so it appears at the item, not as a loose lead comment. **Anti-clobber safeguard:** default `mode='create'` will **not** overwrite an existing note — it writes your text to a local draft file and returns the existing note + a recommendation, so the caller decides. Re-call with `mode='replace'` (overwrite) or `mode='append'` (keep both). *(writer — hidden in `READONLY_MODE`)*

### Users & Workgroups (3)
- `bitrix24_user_get` — get user(s) by ID or filter
- `bitrix24_user_search` — search users by name
- `bitrix24_workgroup_list` — list workgroups and projects

### Chat (9)
- `bitrix24_im_chat_list` / `bitrix24_im_chat_search` — list recent dialogs, find a chat by name
- `bitrix24_im_chat_messages` — read a dialog's messages with reactions and attachments
- `bitrix24_im_file_get` — fetch a file attached to a chat message
- `bitrix24_im_message_send` / `bitrix24_im_message_update` / `bitrix24_im_message_delete` — post, edit and delete messages
- `bitrix24_im_post_file` — post local files into a chat
- `bitrix24_im_message_react` — put a reaction (✅, 👍 and the rest of Bitrix's set) on a message or take it off

### Chat subscriptions (3)
Push new chat messages into a running Claude Code session instead of re-reading the chat. See [Receiving new chat messages](#receiving-new-chat-messages).

- `bitrix24_im_watch_subscribe` — start watching a dialog (`chatNNN` or a user id) for new messages, edits and reactions; history is not replayed
- `bitrix24_im_watch_unsubscribe` — stop watching a dialog
- `bitrix24_im_watch_list` — list watched dialogs with the last message id seen

### CRM e-mail subscriptions (3)
Push new e-mails filed on a CRM lead, deal, contact or company into a running Claude Code session. See [Receiving new CRM e-mails](#receiving-new-crm-e-mails).

- `bitrix24_crm_mail_watch_subscribe` — start watching a CRM owner for new incoming and outgoing e-mails; history is not replayed
- `bitrix24_crm_mail_watch_unsubscribe` — stop watching an owner
- `bitrix24_crm_mail_watch_list` — list watched owners with the newest e-mail id seen

### Knowledge Base (4, optional)
Requires the third-party marketplace app [«База знаний и тестирование» by IT-Solution](https://it-solution.ru/b24apps/prilozhenie_bitrix24_baza_znanii/) installed on your portal. Bitrix24's native REST API does not expose knowledge base content — this app fills the gap with its own REST API.

- `kb_article_get` — fetch a KB article by ID (rendered HTML body, title, access lists, metadata)
- `kb_directory_structure` — list a directory's nested sub-directories and articles (IDs and titles, no bodies)
- `kb_article_save` — create or update an article (HTML body)
- `kb_gpt_ask` — query the KB's built-in GPT assistant

KB tools are registered only when `KB_API_TOKEN` (or `KB_API_TOKEN_OP_REF`) is set; otherwise they're silently skipped.

## Configuration

### Authentication

The server reads the webhook URL from (checked in order):

1. **`BITRIX24_WEBHOOK_URL`** environment variable — the full webhook URL
2. **`BITRIX24_WEBHOOK_OP_REF`** environment variable — a 1Password reference (e.g. `op://Vault/Item/field`), resolved via `op` CLI at startup

### Knowledge Base token (optional)

To enable the `kb_*` tools, install [«База знаний и тестирование»](https://it-solution.ru/b24apps/prilozhenie_bitrix24_baza_znanii/) on your portal, obtain an integration token in the app's settings, and set one of:

1. **`KB_API_TOKEN`** — the raw token string
2. **`KB_API_TOKEN_OP_REF`** — a 1Password reference, same format as above

If neither is set, KB tools are silently omitted and the rest of the server runs normally.

### Settings of your own portal (optional)

| Var | Purpose |
|---|---|
| `BITRIX24_TOOL_NOTES_FILE` | Your own rules for the agent, added to the descriptions of the tools they concern; see below |
| `BITRIX24_UPLOAD_FOLDER_ID` | Numeric ID of the disk folder for files attached to tasks; find it with `disk.storage.getlist`, then `disk.storage.getchildren` and `disk.folder.getchildren`. The webhook's user must be allowed to add files there. Without the variable the agent has to pass `folderId` with every `bitrix24_task_attach_file` and `bitrix24_task_post_image` call |
| `B24_SPEECH_VOCABULARY_FILE` | Names and terms of your trade for the fast and max transcription tiers; see [the max tier](#max-tier--heavy-venv--huggingface-token) |

The notes file is Markdown. Each `##` heading names one or more tools, and the text under it is added to the description of each of them, where the agent sees it when it chooses and calls the tool:

```markdown
Text before the first heading is a comment.

## bitrix24_im_message_send, bitrix24_task_comment_add
Read the latest messages of the conversation before writing. End with the line "(written by an AI agent)".

## bitrix24_task_create
Never set a deadline.
```

The server does not start when the file cannot be read, when a `##` heading names no tool or an unknown one, when a heading has no text, or when a tool name stands under a heading of another level.

### Call transcription (local & private)

All three transcription tiers decode call recordings **on the machine running this MCP** — the audio is never sent to any cloud service. Call recordings are customers' voices (personal data); keeping transcription offline avoids shipping PII to a third-party API and keeps it free.

#### Default tier — zero setup

`bitrix24_call_transcribe` works out of the box. On first use the server bootstraps a managed Python venv at `~/.cache/bitrix24-mcp/whisper-venv`, installs [faster-whisper](https://github.com/SYSTRAN/faster-whisper) into it, and downloads the Whisper `large-v3` model (~3 GB) — so the first call is slow, and subsequent calls are served by a persistent worker pool that keeps the model loaded. The only prerequisite is a `python3` on `PATH` able to create venvs. No ffmpeg is needed for this tier (faster-whisper bundles PyAV for audio decoding).

Environment variables (all optional):

| Var | Default | Purpose |
|---|---|---|
| `B24_TRANSCRIBE_PYTHON` | — | Interpreter that already has `faster-whisper`; set it to skip the managed venv |
| `B24_BOOTSTRAP_PYTHON` | `python3` | Base interpreter used to create the managed venv |
| `B24_TRANSCRIBE_SCRIPT` | bundled `scripts/transcribe_worker.py` | Override the worker script |
| `B24_TRANSCRIBE_CONCURRENCY` | CPU cores ÷ 4 | Parallel transcription workers |
| `B24_WHISPER_MODEL` | `large-v3` | Whisper model name/size |
| `B24_WHISPER_COMPUTE` | `int8` | ctranslate2 compute type |
| `B24_WHISPER_LANG` | `ru` | Language hint; empty = autodetect |

#### Fast tier — one venv

`bitrix24_call_transcribe_fast` runs [GigaAM v2](https://github.com/salute-developers/GigaAM), a Russian-only RNNT model (~5× real-time on CPU, never hallucinates; raw lowercase output). It needs a Python environment with `gigaam` — GigaAM requires Python < 3.13 (which pins a compatible torch) and shells out to the `ffmpeg` binary, so ffmpeg must be on `PATH`:

```bash
brew install ffmpeg            # or your platform's package manager
python3.12 -m venv ~/.venvs/b24-giga
~/.venvs/b24-giga/bin/pip install gigaam soundfile
export B24_FAST_PYTHON=~/.venvs/b24-giga/bin/python
```

#### Max tier — heavy venv + HuggingFace token

`bitrix24_call_transcribe_max` runs GigaAM + Whisper (with anti-hallucination settings and your hotwords) + [pyannote](https://github.com/pyannote/pyannote-audio) speaker diarization, and returns both transcripts plus speaker-tagged segments for the calling model to reconcile. It needs everything from the fast tier plus `faster-whisper` and `pyannote.audio` in one environment, and a HuggingFace token whose account has accepted the gated model terms at [pyannote/speaker-diarization-community-1](https://huggingface.co/pyannote/speaker-diarization-community-1) and [pyannote/segmentation-3.0](https://huggingface.co/pyannote/segmentation-3.0):

```bash
brew install ffmpeg            # or your platform's package manager
python3.12 -m venv ~/.venvs/b24-max
~/.venvs/b24-max/bin/pip install gigaam soundfile faster-whisper pyannote.audio
export B24_MAX_PYTHON=~/.venvs/b24-max/bin/python
export HF_TOKEN=hf_...         # or B24_HF_TOKEN
```

Both tiers mishear brand names and terms they have not been told about. `B24_SPEECH_VOCABULARY_FILE` points to a JSON file with the words Whisper should expect (max tier) and the spellings to correct afterwards (both tiers). The patterns are Python regular expressions and ignore letter case:

```json
{
  "hotwords": "Bitrix24, Voximplant, smart invoice",
  "replacements": { "\\bbitrix[-\\s]?24\\b": "Bitrix24" }
}
```

`B24_FAST_SCRIPT` / `B24_MAX_SCRIPT` override the bundled `scripts/transcribe_fast.py` / `scripts/transcribe_max.py`. Models download on first use: Whisper and pyannote into `~/.cache/huggingface`, GigaAM into `~/.cache/gigaam`.

If a tier's environment is missing, its tool returns a clear, actionable error (`error_type`: `missing_deps` / `missing_hf_token` / `model_not_approved`) and the rest of the server is unaffected. `bad_vocabulary` means that the vocabulary file cannot be read or is not valid.

## Live events in Claude Code

### Receiving new chat messages

The server is also a [Claude Code channel](https://code.claude.com/docs/en/channels-reference): it can push new messages from subscribed chats and new e-mails on subscribed CRM owners into a running session, where new messages, edits and reactions arrive as `<channel source="bitrix24" event="…" dialog_id="…" chat_title="…">` events. The session subscribes to the chats its work depends on and decides what each event calls for, from telling you to replying in the chat. While Claude is busy, events queue and arrive together on its next turn.

Custom channels are a Claude Code research preview, so the session has to be started with the development flag, naming the server key from your `.mcp.json`:

```bash
claude --dangerously-load-development-channels server:bitrix24
```

Claude Code shows a warning dialog on every such launch. The flag is ignored in non-interactive mode (`-p`), and without it Claude Code drops the events silently, which the server cannot detect. Each new subscription therefore sends an `event="subscribed"` event at once, and the server's instructions tell the session to keep checking the chat itself until a bitrix24 event has reached it.

Subscribe from the session with `bitrix24_im_watch_subscribe`, or list dialogs to watch from startup:

| Var | Default | Purpose |
|---|---|---|
| `B24_WATCH_DIALOGS` | — | Comma-separated dialog ids to subscribe to at startup, e.g. `chat123,8` |
| `B24_WATCH_INTERVAL_SEC` | `30` | Poll interval per pass, 5 to 3600 |

The server polls `im.dialog.messages.get` only while at least one dialog is subscribed, and skips messages written by the webhook owner. Edits, deletions and reactions on a chat's latest 50 messages arrive as `event="changes"` events. Reactions on the owner's own messages are reported, and the owner's own edits and reactions are skipped. Subscriptions live as long as the server process, so they end with the session.

### Receiving new CRM e-mails

The same channel carries e-mails filed on CRM owners. Subscribe from the session with `bitrix24_crm_mail_watch_subscribe`, giving the owner type (`lead`, `deal`, `contact` or `company`) and its id. Each pass, the server lists the owner's `CRM_EMAIL` activities through `crm.activity.list` and pushes the new ones as one `<channel source="bitrix24" event="crm_mail" owner_type="…" owner_id="…" activity_ids="…">` event per owner. The event carries the id, time, direction, sender and recipients, subject, attachment names (inline signature logos left out) and the opening of the text of each e-mail. Both incoming and outgoing e-mails are reported, the webhook owner's included.

An e-mail counts as filed on an owner when it is bound to it, so one that Bitrix24 moves from a lead to the deal made from it is still found. A thread is often filed partly on the lead and partly on the deal, so subscribe to both: an e-mail seen through two subscriptions is delivered once. A subscription on the contact finds only e-mails bound to the contact, which a lead or deal thread often is not. Only mail recorded as a CRM activity arrives: a message sent from a mail client whose mailbox does not save it to the CRM is not reported, though a reply quoting it is. The poll interval is `B24_WATCH_INTERVAL_SEC`, shared with the chats.

## Development

```bash
git clone https://github.com/paskal/bitrix24-mcp-server.git
cd bitrix24-mcp-server
npm install          # also compiles to dist/
npm start            # run from the sources
npm run typecheck    # type-check without emitting
npm test             # regression tests (node:test via tsx, no live Bitrix)
npm run build        # compile to dist/
npm run inspect      # open MCP Inspector UI
```

CI runs the type-check, build and tests on Node 24 and 26 for pushes and pull requests.

### Dependency updates

Dependabot proposes npm and GitHub Actions updates weekly, and only for releases at least 7
days old, or 30 days for an npm major version, so a compromised release has time to be caught
and pulled before it is offered. A daily workflow merges a Dependabot pull request once both CI
jobs passed on its head commit. Security updates are the exception GitHub allows no cooldown
for: the workflow holds one back until each npm release it updates is 3 days old. Those merges
rely on the pull request's own CI, since a merge made by the workflow token starts no CI run on
master.

### Testing manually

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | \
  BITRIX24_WEBHOOK_URL="https://..." npx tsx src/index.ts
```

## Architecture

```
src/
  index.ts            # entry point, auth, stdio transport, channel capability
  chat-watch.ts       # chat subscriptions: polls dialogs, pushes new messages as channel events
  crm-mail-watch.ts   # CRM e-mail subscriptions: polls e-mail activities on owners, pushes new e-mails
  bitrix-client.ts    # REST client with rate limiting (2 req/s) and pagination
  kb-client.ts        # IT-Solution KB API client (optional, activated by token)
  tool-notes.ts       # adds the portal's own rules to tool descriptions (BITRIX24_TOOL_NOTES_FILE)
  types.ts            # helpers (textResult, errorResult, zId, status/priority maps)
  tools/
    index.ts          # registers all tool modules
    tasks.ts          # tasks.task.* CRUD
    task-comments.ts  # task.commentitem.*
    task-checklist.ts # task.checklistitem.*
    task-stages.ts    # task.stages.*
    crm-deals.ts      # crm.deal.*
    crm-contacts.ts   # crm.contact.*
    crm-leads.ts      # crm.lead.*
    users.ts          # user.*
    workgroups.ts     # sonet_group.*
    im-chat.ts        # im.chat.*
    kb-articles.ts    # IT-Solution KB: article.*, directory.*, gpt.ask
```

### Bitrix24 API Notes

- **Rate limit:** 2 requests/second for webhooks (enforced by the client's request queue)
- **Pagination:** 50 items per page; `callList()` fetches all pages up to a configurable max
- **Tasks API** uses camelCase field names; **CRM API** uses UPPER_CASE
- **Batch API** (`batch()` method) executes up to 50 sub-requests in a single rate-limited call

## Extending

Add a new tool module:

1. Create `src/tools/my-entity.ts` exporting `registerMyEntityTools(server, client)`
2. Import and call it in `src/tools/index.ts`
3. Use `client.call()` for single requests, `client.callList()` for paginated lists
4. Wrap handlers in try/catch → `errorResult(e)`
5. Validate IDs with `zId` from `types.ts`

## Licence

MIT
