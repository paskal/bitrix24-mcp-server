import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BitrixApiError, type BitrixClient } from "../bitrix-client.js";
import { textResult, errorResult } from "../types.js";

// Default ceiling on how many images bitrix24_im_chat_messages inlines per read,
// so a long chat with many attachments doesn't blow up the response.
const DEFAULT_MAX_INLINE_IMAGES = 20;
// Skip inlining (just note + offer the id) above this size to avoid huge base64 payloads.
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

// MCP content blocks the chat tools can emit.
type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

// A reaction is often the whole reply (a 👍 on «дозаполнив?» is a "yes"), so a chat read that drops
// reactions or gets their type wrong misreads the conversation (caught 2026-08-28). im.dialog.messages.get
// marks a reacted message in params under these keys, but files every reaction, whatever its type,
// under LIKE: a ✅ or a 🔥 reads there as a 👍 (checked 2026-12-13). The keys only tell which messages
// carry reactions; the types come from messageReactions below.
export const REACTION_TYPES = ["LIKE", "KISS", "LAUGH", "ANGRY", "CRY", "FACEPALM", "WONDER"] as const;

// The reaction codes of the newer IM reaction set (im.v2.Chat.Message.Reaction.*), with the emoji
// the web client shows for each. Bitrix documents this list for imbot.v2.Chat.Message.Reaction.add
// and says it may change, so a code missing here is still passed through to Bitrix.
export const REACTION_EMOJI: Readonly<Record<string, string>> = {
  like: "👍", dislike: "👎", faceWithTearsOfJoy: "😂", redHeart: "❤️", neutralFace: "😐", fire: "🔥",
  cry: "😢", slightlySmilingFace: "🙂", winkingFace: "😉", laugh: "😆", kiss: "😘", wonder: "😲",
  slightlyFrowningFace: "🙁", loudlyCryingFace: "😭", faceWithStuckOutTongue: "😛",
  faceWithStuckOutTongueAndWinkingEye: "😜", smilingFaceWithSunglasses: "😎", confusedFace: "😕",
  flushedFace: "😳", thinkingFace: "🤔", angry: "😠", smilingFaceWithHorns: "😈", faceWithThermometer: "🤒",
  facepalm: "🤦", poo: "💩", flexedBiceps: "💪", clappingHands: "👏", raisedHand: "✋",
  smilingFaceWithHeartEyes: "😍", smilingFaceWithHearts: "🥰", pleadingFace: "🥺", relievedFace: "😌",
  foldedHands: "🙏", okHand: "👌", signHorns: "🤘", loveYouGesture: "🤟", clownFace: "🤡",
  partyingFace: "🥳", questionMark: "❓", exclamationMark: "❗", lightBulb: "💡", bomb: "💣",
  sleepingSymbol: "💤", crossMark: "❌", whiteHeavyCheckMark: "✅", eyes: "👀", handshake: "🤝",
  hundredPoints: "💯",
};

// Whether a message from im.dialog.messages.get carries any reaction.
export function hasLegacyReactions(params: Record<string, unknown> | null | undefined): boolean {
  return REACTION_TYPES.some((type) => {
    const ids = params?.[type];
    return Array.isArray(ids) && ids.length > 0;
  });
}

// The users the legacy read lists as having reacted to a message, whatever the reaction.
export function legacyReactors(params: Record<string, unknown> | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const type of REACTION_TYPES) {
    const list = params?.[type];
    if (Array.isArray(list)) for (const id of list) ids.add(String(id));
  }
  return ids;
}

// A reaction code as shown to the model: the emoji with its code, or the bare code when unknown.
export function reactionLabel(code: string): string {
  return REACTION_EMOJI[code] ? `${REACTION_EMOJI[code]} (${code})` : code;
}

// Reactions by message id, each a map of reaction code to the ids of the users who set it.
export type MessageReactions = Map<string, Record<string, string[]>>;

interface ContextAnswer {
  messages?: Array<{ id: number | string }>;
  reactions?: Array<{
    messageId: number | string;
    reactionCounters?: Record<string, number>;
    reactionUsers?: Record<string, Array<number | string>>;
  }>;
  users?: Array<Record<string, unknown>>;
}

// The largest range one getContext call asks for; Bitrix answered range 100 in full.
const CONTEXT_RANGE_MAX = 100;

// The typed reactions of a window of messages from im.dialog.messages.get (any order), read with
// im.v2.Chat.Message.getContext, which answers the messages around one id with their reactions.
// Only messages with a legacy reaction mark are looked up, so a window without reactions costs no
// call. Each call is centred on the newest message still unresolved and reaches back over the window
// below it, so one call covers a window of up to 100 messages. A message the answers do not cover is
// left out of the map; `names` collects the names of the users in the answers.
export async function messageReactions(
  client: BitrixClient,
  window: Array<{ id: number | string; params?: Record<string, unknown> | null }>,
  names?: Map<string, unknown>,
): Promise<MessageReactions> {
  const out: MessageReactions = new Map();
  const ids = window.map((m) => Number(m.id)).sort((a, b) => a - b);
  const pending = new Set(window.filter((m) => hasLegacyReactions(m.params)).map((m) => Number(m.id)));
  // each pass resolves at least its centre message, so this ends; the cap bounds the calls on a portal that answers oddly
  for (let pass = 0; pending.size && pass < 10; pass++) {
    const centre = Math.max(...pending);
    const lowest = Math.min(...pending);
    // the window's messages from the lowest pending one up to the centre, plus a margin for messages
    // the legacy read leaves out
    const span = ids.filter((id) => id >= lowest && id < centre).length;
    const resp = await client.call<ContextAnswer>("im.v2.Chat.Message.getContext", { id: centre, range: Math.min(CONTEXT_RANGE_MAX, span + 5) });
    const answer = resp.result ?? {};
    for (const u of answer.users ?? []) {
      if (names && !names.has(String(u.id))) names.set(String(u.id), u.name ?? u.first_name);
    }
    // Bitrix lists only the first few users of a reaction; a message whose counters exceed its listed
    // users is left out, so it reads as of unknown type instead of as a short list passed off as complete
    const complete = (r: NonNullable<ContextAnswer["reactions"]>[number]) =>
      Object.entries(r.reactionCounters ?? {}).every(([code, n]) => (r.reactionUsers?.[code]?.length ?? 0) >= n);
    const typed = new Map((answer.reactions ?? []).filter(complete).map((r) => [String(r.messageId), r.reactionUsers ?? {}]));
    pending.delete(centre);
    for (const m of answer.messages ?? []) {
      const id = String(m.id);
      pending.delete(Number(id));
      const entry: Record<string, string[]> = {};
      for (const [code, list] of Object.entries(typed.get(id) ?? {})) if (list.length) entry[code] = list.map(String);
      if (Object.keys(entry).length) out.set(id, entry);
    }
  }
  return out;
}

// A reacted message whose typed reactions could not be read: the users from the legacy marks under
// one key that says the type is unknown, so a 🔥 or a ✅ is never passed off as a 👍.
export function untypedReactions(
  params: Record<string, unknown> | null | undefined,
  resolveUser: (id: string) => unknown,
): Record<string, unknown[]> | undefined {
  if (!hasLegacyReactions(params)) return undefined;
  return { "type unknown": [...legacyReactors(params)].map((id) => resolveUser(id) ?? id) };
}

// Reactions for the model: reaction label -> user names, or ids where a name is unknown.
export function namedReactions(
  reactions: Record<string, string[]> | undefined,
  resolveUser: (id: string) => unknown,
): Record<string, unknown[]> | undefined {
  if (!reactions) return undefined;
  const out: Record<string, unknown[]> = {};
  for (const [code, ids] of Object.entries(reactions)) out[reactionLabel(code)] = ids.map((id) => resolveUser(id) ?? id);
  return Object.keys(out).length ? out : undefined;
}

// The display form of a message text: HTML tags and BBCode other than [USER] stripped.
// Lossy by design; a non-string text is passed through unchanged.
export function displayText(text: unknown): unknown {
  return typeof text === "string"
    ? text.replace(/<[^>]+>/g, "").replace(/\[(?!USER)[^\]]+\]/g, "").trim()
    : text;
}

// Resolve a chat/disk file via disk.file.get -> DOWNLOAD_URL and fetch it. The body is read
// only for an image within maxBytes; anything else is described from the response headers and
// the disk metadata and the transfer is cancelled unread, so a PDF or an oversized photo costs
// one round-trip instead of a full download. Throws on an HTTP failure of the download itself.
//
// The urlShow/urlDownload returned inside im.dialog.messages.get are session-signed
// (302 -> login for a webhook), so they can't be fetched headless; DOWNLOAD_URL carries
// the webhook token and serves the original bytes directly.
interface DiskFile { name: string; mime: string; size: number; downloadUrl: string; buffer?: Buffer }

async function fetchDiskFile(
  client: BitrixClient,
  fileId: number | string,
  maxBytes = MAX_INLINE_IMAGE_BYTES,
): Promise<DiskFile | null> {
  const resp = await client.call<Record<string, unknown>>("disk.file.get", { id: fileId });
  const res = resp.result;
  const url = res?.DOWNLOAD_URL;
  if (typeof url !== "string") return null;
  const dl = await fetch(url);
  if (!dl.ok) {
    await dl.body?.cancel();
    throw new Error(`download failed: HTTP ${dl.status}`);
  }
  const mime = (dl.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim();
  const file: DiskFile = {
    name: String(res?.NAME ?? fileId),
    mime,
    size: Number(res?.SIZE ?? dl.headers.get("content-length") ?? 0),
    downloadUrl: url,
  };
  if (!mime.startsWith("image/") || file.size > maxBytes) {
    await dl.body?.cancel();
    return file;
  }
  const buffer = Buffer.from(await dl.arrayBuffer());
  // the metadata can understate the size; the real byte count decides
  return buffer.length > maxBytes ? { ...file, size: buffer.length } : { ...file, size: buffer.length, buffer };
}

export function registerImChatTools(server: McpServer, client: BitrixClient): void {
  server.tool(
    "bitrix24_im_chat_list",
    "List IM chats the current user participates in. Returns recent conversations sorted by last activity. Use to discover chat IDs for reading messages.",
    {
      limit: z.number().optional().describe("Max chats to return (default: 50)"),
      type: z.enum(["all", "chat", "open", "user"]).optional().describe("Filter by type: 'chat' for group chats, 'open' for open channels, 'user' for 1-on-1 (default: all)"),
    },
    async (args) => {
      try {
        const response = await client.call("im.recent.list", {
          LIMIT: args.limit ?? 50,
          ...(args.type && args.type !== "all" ? { FILTER: { TYPE: args.type } } : {}),
        });
        const result = response.result as Record<string, unknown> | null;
        if (!result || !("items" in result)) {
          return textResult("No chats found");
        }

        const items = result.items as Array<Record<string, unknown>>;
        const formatted = items.map((item) => {
          const chat = item.chat as Record<string, unknown> | undefined;
          const user = item.user as Record<string, unknown> | undefined;
          return {
            type: item.type,
            dialogId: chat?.id ? `chat${chat.id}` : item.id,
            chatId: chat?.id,
            title: chat?.name ?? (user ? `${user.first_name} ${user.last_name}` : item.id),
            lastMessage: item.message ? (item.message as Record<string, unknown>).text : null,
            lastDate: item.message ? (item.message as Record<string, unknown>).date : null,
            counter: item.counter,
          };
        });
        return textResult(formatted);
      } catch (e) { return errorResult(e); }
    },
  );

  server.tool(
    "bitrix24_im_chat_messages",
    "Read messages from a Bitrix24 IM chat. Use for reading task chats, group chats, or 1-on-1 dialogs. For task chats, the DIALOG_ID is 'chatNNN' where NNN is the task's chatId field. Messages carry a 'reactions' object when anyone reacted, keyed by emoji and reaction code ({'👍 (like)': ['Александр Верхотуров'], '✅ (whiteHeavyCheckMark)': […]}); a key 'type unknown' means the type could not be read. Treat a reaction as a reply: a 👍 on a question is a 'yes', a ✅ acknowledges the message or marks it done depending on what it says, an unanswered message with a reaction is not unanswered. Set or remove a reaction with bitrix24_im_message_react. Messages with attachments carry a 'files' array (fileId, name, type, dimensions); image attachments are inlined as viewable images by default so you see what a human reading the chat sees. Non-image files and over-sized images are listed by metadata — fetch them with bitrix24_im_file_get. ⚠️ TEXT FIELDS: 'text' is the display-rendered form with BBCode/HTML stripped — it is LOSSY. A message containing [URL=https://…]#146426[/URL] comes back as bare '#146426', and [USER=…] mentions and [B]bold[/B] are flattened the same way. When the original markup exists, the message also carries 'textRaw' with it intact. NEVER rebuild a message for bitrix24_im_message_update from 'text' — you will silently destroy every link, mention and format in it (caught 2026-07-24: an edited ads report lost all 8 CRM deep links). Edit from 'textRaw', or re-author the BBCode explicitly.",
    {
      dialogId: z.string().describe("Dialog ID: 'chatNNN' for group/task chats, or user ID as string for 1-on-1"),
      limit: z.number().optional().describe("Max messages to return (default: 20)"),
      firstId: z.number().optional().describe("Return only messages newer than this message ID. Do not combine with lastId: Bitrix applies only one of them"),
      lastId: z.number().optional().describe("Return only messages older than this message ID (for pagination — pass the smallest ID from the previous response to go further back in history). Do not combine with firstId"),
      includeImages: z.boolean().optional().describe("Inline image attachments as viewable images (default: true). Set false for a text-only, lower-token read."),
      maxImages: z.number().optional().describe(`Cap on inlined images per read (default: ${DEFAULT_MAX_INLINE_IMAGES}).`),
    },
    async (args) => {
      // Bitrix honours FIRST_ID and drops LAST_ID when both are sent, which would return an unbounded window
      const hasFirst = args.firstId !== undefined;
      const hasLast = args.lastId !== undefined;
      if (hasFirst && hasLast) return errorResult("pass firstId or lastId, not both");
      try {
        // Without FIRST_ID or LAST_ID, Bitrix starts from the owner's first unread message when the
        // unread count exceeds LIMIT, so the newest messages go missing; a LAST_ID ceiling reads the latest.
        const response = await client.call("im.dialog.messages.get", {
          DIALOG_ID: args.dialogId,
          LIMIT: args.limit ?? 20,
          // 0 is a real cursor: firstId 0 reads the chat from its oldest message
          ...(hasFirst ? { FIRST_ID: args.firstId } : {}),
          ...(hasLast ? { LAST_ID: args.lastId } : hasFirst ? {} : { LAST_ID: Number.MAX_SAFE_INTEGER }),
        });
        const result = response.result as Record<string, unknown> | null;
        if (!result || !("messages" in result)) {
          return textResult("No messages found");
        }

        const messages = result.messages as Array<Record<string, unknown>>;
        const users = (result.users as Array<Record<string, unknown>>) ?? [];
        const userMap = new Map(users.map((u) => [String(u.id), u.name ?? u.first_name]));

        // im.dialog.messages.get returns a flat files[] array; a message links its
        // attachments via params.FILE_ID. Build a lookup so we can surface them.
        const files = (result.files as Array<Record<string, unknown>>) ?? [];
        const fileMap = new Map(files.map((f) => [String(f.id), f]));

        const messageFileIds = (m: Record<string, unknown>): string[] => {
          const p = (m.params as Record<string, unknown>) ?? {};
          const ids = p.FILE_ID;
          return Array.isArray(ids) ? ids.map(String) : [];
        };

        // typed reactions; a failed lookup leaves the legacy marks, shown without a type since they have none
        const typed = await messageReactions(client, messages as Array<{ id: number; params?: Record<string, unknown> }>, userMap)
          .catch((): MessageReactions => new Map());

        const formatted = messages.map((m) => {
          const attached = messageFileIds(m)
            .map((id) => fileMap.get(id))
            .filter((f): f is Record<string, unknown> => Boolean(f))
            .map((f) => ({
              fileId: f.id,
              name: f.name,
              type: f.type,
              ...(f.image ? { dimensions: f.image } : {}),
              size: f.size,
            }));
          // `text` is display-rendered (BBCode/HTML stripped) and is LOSSY — never feed it back
          // into bitrix24_im_message_update, or links/mentions/bold are silently destroyed.
          // `textRaw` preserves the original markup so an edit can round-trip losslessly.
          const reactions = namedReactions(typed.get(String(m.id)), (id) => userMap.get(id))
            ?? untypedReactions(m.params as Record<string, unknown> | undefined, (id) => userMap.get(id));
          const rawText = typeof m.text === "string" ? m.text : undefined;
          const shown = displayText(m.text);
          return {
            id: m.id,
            author: userMap.get(String(m.author_id)) ?? m.author_id,
            date: m.date,
            text: shown,
            ...(rawText !== undefined && rawText !== shown ? { textRaw: rawText } : {}),
            ...(attached.length ? { files: attached } : {}),
            ...(reactions ? { reactions } : {}),
          };
        });

        const content: ContentBlock[] = [{ type: "text", text: JSON.stringify(formatted, null, 2) }];

        const includeImages = args.includeImages ?? true;
        const maxImages = args.maxImages ?? DEFAULT_MAX_INLINE_IMAGES;
        if (includeImages) {
          // Inline oldest-first, matching natural reading order.
          let count = 0;
          let capped = false;
          for (const m of [...messages].reverse()) {
            if (count >= maxImages) { capped = true; break; }
            for (const id of messageFileIds(m)) {
              const f = fileMap.get(id);
              if (!f || f.type !== "image") continue;
              if (count >= maxImages) { capped = true; break; }
              // the listing already carries the size: skip the round-trips for a known oversized image
              if (Number(f.size ?? 0) > MAX_INLINE_IMAGE_BYTES) {
                content.push({ type: "text", text: `[image "${String(f.name)}" on msg ${String(m.id)} is ${String(f.size)} bytes — too large to inline; fetch with bitrix24_im_file_get fileId ${id}]` });
                continue;
              }
              // a failed download skips this one file; the rest of the chat still renders
              const fetched = await fetchDiskFile(client, id).catch(() => null);
              if (!fetched || !fetched.mime.startsWith("image/")) continue;
              if (!fetched.buffer) {
                content.push({ type: "text", text: `[image "${fetched.name}" on msg ${String(m.id)} is ${fetched.size} bytes — too large to inline; fetch with bitrix24_im_file_get fileId ${id}]` });
                continue;
              }
              content.push({ type: "text", text: `▼ image on msg ${String(m.id)} (${fetched.name}, ${String(m.date ?? "")}):` });
              content.push({ type: "image", data: fetched.buffer.toString("base64"), mimeType: fetched.mime });
              count++;
            }
          }
          if (capped) {
            content.push({ type: "text", text: `[inlined first ${maxImages} images; fetch the rest individually with bitrix24_im_file_get]` });
          }
        }

        return { content };
      } catch (e) { return errorResult(e); }
    },
  );

  server.tool(
    "bitrix24_im_message_send",
    "Send a NEW Bitrix24 IM message. Use this to message a person privately (1-on-1) or post into a group/task chat — it's the send counterpart to bitrix24_im_message_update (edit) and bitrix24_im_message_delete. The message is sent under the webhook owner's identity. For a PRIVATE 1-on-1 message pass the recipient's numeric user ID as dialogId (e.g. '8' for Aleksandr); for a group/task chat pass 'chatNNN'. Returns the new message ID (reuse it with update/delete). FORMATTING — plain text + BBCode only; Bitrix does NOT parse Markdown (**bold**, `backticks`, # headings render literally). Supported: [B]bold[/B], [I]italic[/I], [U]under[/U], [S]strike[/S], [URL=...]text[/URL], [USER=ID]Name[/USER] mentions. For bullet lists put a literal • at the line start — [*]/[LIST] do NOT render in chat (they show as literal «[*]»); no tag exists for inline code/filename, wrap in «…». When attaching a file to a chat (the disk im.disk.file.commit MESSAGE caption), keep the caption to ONE short line and post any long explanation as a SEPARATE following message — captions render in an oversized font, so a multi-paragraph caption becomes a wall of text. To post a comment onto a TASK specifically, prefer bitrix24_task_comment_add (it also shows in the task comment section). DISCLOSURE — the message text MUST end with a final line, on its own, reading exactly «(написано агентом)»: it posts under the human owner's account but is agent-written, and this line discloses that to the reader (owner rule, favor-group). BEFORE SENDING, every time (owner rules, favor-group): (1) read the last messages of this dialog in this same turn with bitrix24_im_chat_messages; a reaction on a message counts as its reply. (2) If the message answers the previous message in an unbroken question-then-answer context, open with the answer: no greeting, no name, no restating of the question. The agent thanks nobody in writing: when someone did work for us (did what we asked, answered a long list, found our mistake), put ✅ or 👍 on their message with bitrix24_im_message_react and write nothing about it, 👍 only where it cannot read as a «да» to a question. In a group chat name a person only when you want an action from them, and never in a reply to that person's own message. (3) Address per person as the «Forms of address» list in the project's CLAUDE.md says; «вы» for anyone absent from that list. (4) Only what the reader needs; never tell them what to do with it, how to answer or by when, and ask with a question or one «пожалуйста», never a bare order (the nine rules in outward-draft §3, «How it reads to a colleague»): no agent process, no history of earlier versions or of mistakes the reader never saw, no recap of what was checked, nothing already answered in the thread. A mistake of ours that the reader saw is owned in one clause. (5) Every lead, deal, contact, task or page id carries its deep link as [URL=…]#NNNNN[/URL]. (6) The Codex selection review from the outward-draft skill has run on this exact text, unless Dmitry waived it for this message. (7) No em-dashes, no hard line wraps: one paragraph per line, a blank line between paragraphs.",
    {
      dialogId: z.string().describe("Recipient: numeric user ID as a string for a private 1-on-1 message (e.g. '6'), or 'chatNNN' for a group/task chat"),
      text: z.string().describe("Message text — plain text + BBCode only, NO Markdown. Bullet lines start with • (not [*]). See tool description for the full formatting contract + the file-caption rule."),
    },
    async (args) => {
      try {
        const response = await client.call("im.message.add", {
          DIALOG_ID: args.dialogId,
          MESSAGE: args.text,
        });
        return textResult({ messageId: response.result });
      } catch (e) { return errorResult(e); }
    },
  );

  server.tool(
    "bitrix24_im_message_delete",
    "Delete a message from a Bitrix24 IM chat (including task chats). Pass the numeric message ID as returned by bitrix24_im_chat_messages or bitrix24_task_comment_list. Only the message author or admins can delete.",
    {
      messageId: z.number().describe("Numeric ID of the message to delete"),
    },
    async (args) => {
      try {
        const response = await client.call("im.message.delete", {
          MESSAGE_ID: args.messageId,
        });
        return textResult(response.result === true ? "Deleted" : response.result);
      } catch (e) { return errorResult(e); }
    },
  );

  server.tool(
    "bitrix24_im_message_update",
    "Edit the text of a Bitrix24 IM chat message (including task chats). Pass the numeric message ID and the new text. Only the message author can edit. Same formatting rules as bitrix24_im_message_send: plain text + BBCode only (no Markdown), bullet lines start with a literal • (not [*]). Keep the «(написано агентом)» disclosure line as the final line of the edited text (owner rule, favor-group). ⚠️ The text you pass REPLACES the message wholesale — there is no merge. If you are editing an existing message, build the new text from that message's 'textRaw' (bitrix24_im_chat_messages), NOT from its 'text', which has BBCode stripped: round-tripping 'text' silently deletes every [URL=…] deep link, [USER=…] mention and [B]bold[/B]. Re-emit CRM references in full BBCode, e.g. [URL=https://fs-group.bitrix24.ru/crm/lead/details/NNNNN/]#NNNNN[/URL]. The seven BEFORE SENDING checks listed on bitrix24_im_message_send apply to the edited text as well; prefer editing an existing message over posting a correction as a new one.",
    {
      messageId: z.number().describe("Numeric ID of the message to edit"),
      text: z.string().describe("New message text (BBCode supported, e.g. [USER=854]Name[/USER] for mentions)"),
    },
    async (args) => {
      try {
        const response = await client.call("im.message.update", {
          MESSAGE_ID: args.messageId,
          MESSAGE: args.text,
        });
        return textResult(response.result === true ? "Updated" : response.result);
      } catch (e) { return errorResult(e); }
    },
  );

  server.tool(
    "bitrix24_im_message_react",
    "Put a reaction on a Bitrix24 IM chat message, or take one off, as the webhook owner. Works on any message the owner can see, task chat messages included: for a task with a chat, the lowercase 'id' that bitrix24_task_comment_list returns is the message ID. The uppercase 'ID' it returns for an old task without a chat is a forum comment, not a message: never pass it here. Use it to acknowledge help without writing a reply: ✅ (whiteHeavyCheckMark) when someone did what was asked, 👍 (like) only where it cannot read as a «да» to a question. Reactions add up: setting one leaves the owner's other reactions on that message in place, and taking one off removes only that code. Setting a reaction the owner already has, or removing one they do not have, changes nothing and is reported as such. Codes: whiteHeavyCheckMark ✅, like 👍, dislike 👎, eyes 👀, okHand 👌, handshake 🤝, fire 🔥, redHeart ❤️, clappingHands 👏, thinkingFace 🤔, questionMark ❓, exclamationMark ❗, crossMark ❌, and the rest of Bitrix's documented set (" + Object.keys(REACTION_EMOJI).length + " codes in all, camelCase emoji names such as faceWithTearsOfJoy).",
    {
      messageId: z.number().int().positive().describe("Numeric ID of the message to react to (from bitrix24_im_chat_messages, or a task comment ID)"),
      reaction: z.string().regex(/^[A-Za-z]+$/, "A camelCase reaction code such as whiteHeavyCheckMark").describe("Reaction code, e.g. 'whiteHeavyCheckMark' for ✅ or 'like' for 👍"),
      remove: z.boolean().optional().describe("Take the owner's reaction with this code off the message instead of putting it on (default: false)"),
    },
    async (args) => {
      const reaction = args.reaction as string;
      const remove = args.remove === true;
      const shown = REACTION_EMOJI[reaction] ? `${REACTION_EMOJI[reaction]} (${reaction})` : reaction;
      try {
        const response = await client.call(remove ? "im.v2.Chat.Message.Reaction.delete" : "im.v2.Chat.Message.Reaction.add", {
          messageId: args.messageId,
          reaction,
        });
        // the v2 controller wraps its answer: { result: { result: true } }
        if ((response.result as { result?: unknown } | null)?.result !== true) {
          return errorResult(`unexpected answer from Bitrix: ${JSON.stringify(response.result)}`);
        }
        return textResult(remove ? `Removed ${shown}` : `Set ${shown}`);
      } catch (e) {
        if (e instanceof BitrixApiError) {
          if (!remove && e.code === "REACTION_ALREADY_SET") return textResult(`Already set: ${shown}`);
          // add answers REACTION_NOT_FOUND for an unknown code; delete answers it for an unknown code and for
          // one the owner has not set, so only a known code is taken to mean "not set"
          if (remove && e.code === "REACTION_NOT_FOUND") {
            return REACTION_EMOJI[reaction]
              ? textResult(`Not set, nothing removed: ${shown}`)
              : errorResult(`«${reaction}» is not a known reaction code, or it is not set; nothing removed`);
          }
          if (!remove && e.code === "REACTION_NOT_FOUND") return errorResult(`unknown reaction code «${reaction}»`);
        }
        return errorResult(e);
      }
    },
  );

  server.tool(
    "bitrix24_im_chat_search",
    "Search for IM chats by name/title. Useful for finding workgroup chats, project chats, or specific conversations.",
    {
      query: z.string().describe("Search query (chat name or partial match)"),
    },
    async (args) => {
      try {
        const response = await client.call("im.search.chat.list", {
          FIND: args.query,
        });
        const result = response.result as Array<Record<string, unknown>> | null;
        if (!result || result.length === 0) {
          return textResult("No chats found");
        }

        const formatted = result.map((chat) => ({
          chatId: chat.id,
          dialogId: `chat${chat.id}`,
          title: chat.name ?? chat.title,
          type: chat.type,
          memberCount: chat.member_count,
          lastMessageDate: chat.date_last_message,
        }));
        return textResult(formatted);
      } catch (e) { return errorResult(e); }
    },
  );

  server.tool(
    "bitrix24_im_file_get",
    "Fetch a single file attached to a Bitrix24 chat message by its fileId (from bitrix24_im_chat_messages files[].fileId). Images are returned as viewable image content; other file types return metadata plus a webhook-authenticated download URL. Use this for attachments bitrix24_im_chat_messages didn't inline (non-images, or images past the inline size/count cap).",
    {
      fileId: z.number().describe("Numeric disk file ID from a chat message's files[] entry"),
    },
    async (args) => {
      try {
        const file = await fetchDiskFile(client, args.fileId);
        if (!file) return textResult("File not found or no download URL available");
        const { name, mime, size, downloadUrl, buffer } = file;
        if (buffer) {
          return {
            content: [
              { type: "text" as const, text: `${name} (${mime}, ${size} bytes)` },
              { type: "image" as const, data: buffer.toString("base64"), mimeType: mime },
            ],
          };
        }
        return textResult({ name, mime, size, downloadUrl });
      } catch (e) { return errorResult(e); }
    },
  );

  server.tool(
    "bitrix24_im_post_file",
    "Post local file(s) of ANY type into a Bitrix24 chat — .txt/.docx/.pdf/.zip/images alike — in a group/workgroup/project chat, a task chat, or a 1-on-1. This is the attachment counterpart to bitrix24_im_message_send (which is text-only) and the chat equivalent of bitrix24_task_attach_file / bitrix24_task_post_image (which only post into a TASK). IMAGES additionally render INLINE as a preview thumbnail; every other type posts as a normal downloadable file message with the caption — so use this whenever a file has to reach a chat, not just for pictures. Under the hood it uploads each file into the CHAT'S OWN disk folder and commits it (im.disk.folder.get → disk.folder.uploadfile → im.disk.file.commit) — the native-client flow, so every chat member can see it regardless of shared-folder permissions. One SEPARATE message is posted per file (Bitrix renders multiple images stacked in a single message with broken placeholders), and the same `message` caption is reused on each; for distinct captions call once per file. CAPTION RULE — the file-commit caption renders in an OVERSIZED font, so keep it to ONE short line and post any long explanation as a separate bitrix24_im_message_send message. Returns an array of the created message IDs. Same disclosure convention as bitrix24_im_message_send applies to any accompanying text message. ALWAYS prefer this over hand-rolling the upload with curl: it uses a proper multipart encoder, so filenames containing commas, spaces or Cyrillic are handled correctly, whereas `curl -F 'file=@x;filename=a, b.txt'` treats the comma as a multi-file separator and dies with «curl: (26) Failed to open/read local data» (caught 2026-07-24).",
    {
      dialogId: z.string().describe("Target chat: 'chatNNN' for a group/task chat, or a numeric user ID for a 1-on-1"),
      filePaths: z.array(z.string()).min(1).describe("Absolute local path(s) to the file(s) — any type. One message is posted per file."),
      message: z.string().optional().describe("Short one-line caption, reused on each file's message (see the caption rule). Optional — omit for no caption."),
    },
    async (args) => {
      try {
        const results: Array<{ file: string; messageId: number; diskFileId: number }> = [];
        for (const filePath of args.filePaths) {
          const r = await client.postChatFile(args.dialogId, filePath, args.message ?? "");
          results.push({ file: filePath, messageId: r.messageId, diskFileId: r.diskFileId });
        }
        return textResult({ posted: results.length, messages: results });
      } catch (e) { return errorResult(e); }
    },
  );
}
