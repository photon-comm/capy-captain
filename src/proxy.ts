import { ApiError } from "@photon-ai/api";
import type { Message, Photon } from "@photon-ai/api/2026-07-01";
import type { Captain, Capy, CapyMessage } from "./capy.ts";
import { contactCard } from "./card.ts";
import { type Config, normalizeHandle } from "./config.ts";

type Chat = { spaceId: string; senderId: string };
type Content = Parameters<Photon["projects"]["sendMessage"]>[0]["body"]["content"];

interface Inbound {
  id: string;
  chat: Chat;
  /** The number the person wrote to. */
  line: string;
  handles: string[];
  text: string;
  attachmentIds: string[];
  /** The message a reaction is on. */
  reactedTo: string | undefined;
}

/** Passes messages between one Captain and the chat that last wrote to it. */
export class CaptainProxy {
  readonly #photon: Photon;
  readonly #capy: Capy;
  readonly #config: Config;
  readonly #path: { projectId: string };
  readonly #startedAt = Date.now();
  #captain: Captain | undefined;
  #problem = "I'm still getting connected. Try me again in a moment.";
  #chat: Chat | undefined;
  #photonCursor = 0;
  #capyCursor: string | undefined;
  #askKey: string | undefined;
  readonly #knownChats = new Set<string>();

  constructor(photon: Photon, capy: Capy, config: Config) {
    this.#photon = photon;
    this.#capy = capy;
    this.#config = config;
    this.#path = { projectId: config.photonProjectId };
  }

  /** Finds the Captain by ID or name. */
  async connect(): Promise<void> {
    const wanted = this.#config.captain;
    try {
      const captains = await this.#capy.listCaptains();
      const matches = captains.filter(
        (captain) => captain.id === wanted || captain.name.toLowerCase() === wanted.toLowerCase(),
      );
      if (matches.length !== 1) {
        const visible = captains.map((captain) => `${captain.name} (${captain.id})`).join(", ") || "none";
        console.error(`CAPY_CAPTAIN "${wanted}" matches ${matches.length} Captains. This key can see: ${visible}`);
        throw new Error("CAPY_CAPTAIN doesn't match exactly one Captain. The proxy's logs list the ones it can see.");
      }
      this.#captain = matches[0]!;
      this.#askKey = this.#captain.ask?.key;
      console.log(`Connected to ${this.#captain.name} (${this.#captain.id})`);
    } catch (error) {
      this.#problem = `I can't reach your Captain right now. ${(error as Error).message}`;
      throw error;
    }
  }

  /** Finds the chat the Captain's messages go to until someone writes again. */
  async restoreChat(): Promise<void> {
    const { items } = await this.#photon.projects.listMessages({
      path: this.#path,
      query: { direction: "received", order: "desc", pageSize: 100 },
    });
    this.#chat = items.map(readInbound).find((message) => message && this.#allows(message))?.chat;
  }

  async readPhoton(): Promise<void> {
    const stream = this.#photon.events.subscribe({ ...this.#path, startSeq: this.#photonCursor });
    for await (const item of stream) {
      if (item.kind === "started") {
        console.log("Listening for messages");
        this.#photonCursor ||= item.startSeq;
        continue;
      }
      if (item.kind === "undecodable") console.error(`Skipped an event: ${item.error.message}`);
      if (item.kind === "delivery" && !item.event.unknown) {
        const { id, type, data } = item.event;
        let message: Inbound | undefined;
        if (type === "message.received") message = readInbound(data.object as Message);
        if (type === "message.updated") message = readVote(id, data.object as Message);
        if (message && this.#allows(message)) await this.#toCaptain(message);
      }
      this.#photonCursor = item.seq;
    }
  }

  async readCaptain(): Promise<void> {
    if (!this.#captain) await this.connect();
    for await (const frame of this.#capy.stream(this.#captain!.id, this.#capyCursor)) {
      if (frame.event === "error") throw new Error(`Capy stream: ${frame.data.code}`);
      if (frame.event === "status") {
        if (frame.data.status !== "working") await this.#sendAsk();
        continue;
      }
      // The first connection replays the whole transcript, so skip what came before this start.
      if (frame.data.source === "assistant" && Date.parse(frame.data.createdAt) >= this.#startedAt) {
        await this.#toChat(frame.data);
      }
      this.#capyCursor = frame.id;
    }
  }

  async #toCaptain(message: Inbound): Promise<void> {
    const { id, chat, text, attachmentIds, reactedTo } = message;
    if (!text && attachmentIds.length === 0) return;
    try {
      if (!this.#captain) throw new Error(this.#problem);
      if (this.#config.welcomeCard && (await this.#isFirst(message))) {
        await this.#welcome(message, this.#captain);
        return;
      }
      this.#chat = chat;
      const files = await Promise.all(attachmentIds.map((attachmentId) => this.#download(attachmentId)));
      const target = reactedTo ? await this.#quote(reactedTo) : "";
      await this.#capy.send(this.#captain.id, id, text + target || "(no text, see the attached file)", files);
      // "Read" on the phone means the Captain has the message.
      await this.#photon.projects.markSpaceRead({ path: { ...this.#path, spaceId: chat.spaceId } }).catch(() => {});
    } catch (error) {
      console.error("Couldn't pass a message to the Captain:", error);
      const reason = this.#captain ? "That one didn't reach me. Mind sending it again?" : this.#problem;
      await this.#sendText(chat, `failed:${id}`, reason);
    }
  }

  /** Photon's history says whether anything came before this message, so nothing is stored here. */
  async #isFirst({ id, chat }: Inbound): Promise<boolean> {
    if (this.#knownChats.has(chat.spaceId)) return false;
    const { items } = await this.#photon.projects.listMessages({
      path: this.#path,
      query: { spaceId: chat.spaceId, perspectiveUserId: chat.senderId, order: "asc", pageSize: 1 },
    });
    this.#knownChats.add(chat.spaceId);
    const oldest = items[0];
    // The list can lag behind the stream, so an empty one also means this is the first message.
    return !oldest || (oldest.platform !== "UNKNOWN" && oldest.id === id);
  }

  async #welcome({ id, chat, line }: Inbound, captain: Captain): Promise<void> {
    const card = await contactCard(captain.name, line, captain.avatar);
    await this.#sendFile(chat, `welcome:${id}:card`, card);
    const text = [
      `Hey, I'm ${captain.name}, your Capy Captain 👋`,
      "Save my contact, then tell me what you need. My crew's ready.",
      "If you already asked for something, send it once more so I don't miss it.",
    ].join("\n\n");
    await this.#sendText(chat, `welcome:${id}`, text);
  }

  async #toChat(message: CapyMessage): Promise<void> {
    const chat = this.#chat;
    if (!chat) {
      console.log("The Captain wrote, but nobody has messaged this line yet");
      return;
    }
    const { text, choices } = splitPoll(tidy(message.text));
    if (text) await this.#sendText(chat, `capy:${message.id}`, text);
    for (const { file } of message.attachments ?? []) {
      const key = `capy:${message.id}:${file.fileId}`;
      try {
        await this.#sendFile(chat, key, await this.#capy.download(this.#captain!.id, file));
      } catch (error) {
        console.error(`Couldn't send ${file.name}:`, error);
        await this.#sendText(chat, `${key}:failed`, `I couldn't send ${file.name} here. Open it in Capy: https://capy.ai`);
      }
    }
    if (choices.length > 0) await this.#sendPoll(chat, `capy:${message.id}:poll`, choices);
  }

  /** Passes on what the Captain is waiting for you to decide or do. */
  async #sendAsk(): Promise<void> {
    const { ask } = await this.#capy.getCaptain(this.#captain!.id);
    if (!ask || ask.key === this.#askKey) return;
    this.#askKey = ask.key;
    if (!this.#chat || !ask.text) return;
    const how =
      ask.kind === "conversation"
        ? "Reply here and I'll take it from there."
        : "This one's waiting for you in Capy: https://capy.ai";
    await this.#sendText(this.#chat, `ask:${ask.key}:${Date.now()}`, `I need you on this one: ${ask.text}\n\n${how}`);
  }

  #allows({ handles }: Inbound): boolean {
    const { allowedUsers } = this.#config;
    return !allowedUsers || handles.some((handle) => allowedUsers.has(normalizeHandle(handle)));
  }

  /** Says which message a reaction is on. The reaction still counts if that message can't be read. */
  async #quote(messageId: string): Promise<string> {
    const message = await this.#photon.projects.getMessage({ path: { ...this.#path, messageId } }).catch(() => undefined);
    if (message?.platform !== "imessage" && message?.platform !== "whatsapp") return "";
    const text = readContent(message.content).text.replace(/\s+/g, " ");
    if (!text) return " to a file";
    return ` to: "${text.length > 200 ? `${text.slice(0, 200)}…` : text}"`;
  }

  async #download(attachmentId: string): Promise<File> {
    const path = { ...this.#path, attachmentId };
    const [info, blob] = await Promise.all([
      this.#photon.projects.getAttachment({ path }),
      this.#photon.projects.downloadAttachment({ path }),
    ]);
    return new File([blob], info.filename ?? "file", { type: info.contentType });
  }

  async #sendText(chat: Chat, key: string, text: string): Promise<void> {
    try {
      await this.#send(chat, key, { type: "text", format: "markdown", text });
    } catch (error) {
      console.error("Couldn't send a message:", error);
      // WhatsApp refuses Markdown that contains HTML. Other failures would fail again.
      if (!(error instanceof ApiError) || (error.status !== 400 && error.status !== 422)) return;
      await this.#send(chat, `${key}:plain`, { type: "text", format: "plain", text }).catch(console.error);
    }
  }

  /** WhatsApp has no polls, so the choices go there as a list. */
  async #sendPoll(chat: Chat, key: string, choices: string[]): Promise<void> {
    try {
      await this.#send(chat, key, { type: "poll", options: choices.map((text) => ({ text })) });
    } catch (error) {
      console.log(`Sent the choices as text: ${(error as Error).message}`);
      await this.#sendText(chat, `${key}:text`, choices.map((choice) => `- ${choice}`).join("\n"));
    }
  }

  async #sendFile(chat: Chat, key: string, body: File): Promise<void> {
    const { id } = await this.#photon.projects.uploadAttachment({ path: this.#path, body });
    await this.#send(chat, key, { type: "attachment", attachmentId: id });
  }

  async #send(chat: Chat, idempotencyKey: string, content: Content): Promise<void> {
    await this.#photon.projects.sendMessage({
      path: this.#path,
      headers: { idempotencyKey },
      body: { ...chat, content },
    });
  }
}

/** Reads a direct iMessage or WhatsApp message from a person. Anything else is undefined. */
export function readInbound(message: Message): Inbound | undefined {
  if (message.platform !== "imessage" && message.platform !== "whatsapp") return undefined;
  const { id, space, sentBy, receivedBy, content, parentMessageId } = message;
  if (space.platform === "UNKNOWN" || space.kind !== "direct") return undefined;
  if (sentBy.platform === "UNKNOWN" || sentBy.kind !== "human") return undefined;
  if (!receivedBy || receivedBy.platform === "UNKNOWN") return undefined;
  // WhatsApp can identify people by an opaque ID, with the phone number in the details.
  const numberOf = (user: typeof sentBy) => (user.platform === "whatsapp" ? user.details.phoneNumber : undefined);
  return {
    id,
    chat: { spaceId: space.id, senderId: receivedBy.id },
    line: numberOf(receivedBy) ?? receivedBy.handle,
    handles: [sentBy.handle, numberOf(sentBy) ?? ""],
    ...readContent(content),
    reactedTo: content.type === "reaction" ? parentMessageId : undefined,
  };
}

/** Reads the person's vote on a poll the proxy sent. */
function readVote(eventId: string, message: Message): Inbound | undefined {
  if (message.platform !== "imessage" || message.content.type !== "poll") return undefined;
  const { space, sentBy, addressedTo, content } = message;
  if (space.platform === "UNKNOWN" || space.kind !== "direct") return undefined;
  if (sentBy.platform === "UNKNOWN" || sentBy.kind !== "agent") return undefined;
  if (!addressedTo || addressedTo.platform === "UNKNOWN") return undefined;
  const chosen = content.votes?.find(({ userId }) => userId === addressedTo.id)?.optionIds ?? [];
  const votes = content.options.filter(({ id }) => id && chosen.includes(id)).map(({ text }) => `"${text}"`);
  if (votes.length === 0) return undefined;
  const choices = content.options.map(({ text }) => text).join(" / ");
  return {
    id: eventId,
    chat: { spaceId: space.id, senderId: sentBy.id },
    line: sentBy.handle,
    handles: [addressedTo.handle],
    text: `Voted ${votes.join(" and ")} in the poll: ${choices}`,
    attachmentIds: [],
    reactedTo: undefined,
  };
}

function readContent(content: Extract<Message, { platform: "imessage" | "whatsapp" }>["content"]) {
  const text: string[] = [];
  const attachmentIds: string[] = [];
  for (const part of content.type === "group" ? content.parts : [content]) {
    if (part.type === "text") text.push(part.format === "xml" ? stripTags(part.text) : part.text);
    if (part.type === "attachment" || part.type === "voice") attachmentIds.push(part.attachmentId);
    if (part.type === "reaction") {
      const isImage = "attachmentId" in part;
      if (isImage) attachmentIds.push(part.attachmentId);
      text.push(`Reacted with ${isImage ? "the attached image" : part.reaction}`);
    }
  }
  return { text: text.join("\n").trim(), attachmentIds };
}

/** iMessage sends text with mentions, underlines or effects as XML. */
function stripTags(xml: string): string {
  const entities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
  return xml.replace(/<[^>]+>/g, "").replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => entities[name]!);
}

/** Takes the choices off the end of a message: a line that says "Poll:", then a list of 2 to 12. */
export function splitPoll(markdown: string): { text: string; choices: string[] } {
  const text = markdown.trim();
  const match = /(?:^|\n)[*_]*poll[*_]*:[*_]*\s*\n((?:[ \t]*[-*] .+(?:\n|$)){2,12})$/i.exec(text);
  if (!match) return { text, choices: [] };
  const choices = match[1]!.trim().split("\n").map((line) => line.replace(/^\s*[-*] /, "").replace(/\*\*|`/g, "").trim());
  return { text: text.slice(0, match.index).trim(), choices };
}

/** Captains link to files and drives that only open in Capy, so keep just the label. */
export function tidy(markdown: string): string {
  return markdown.replace(/!?\[([^\]]*)\]\((?!https?:\/\/)[^)]*\)/g, "$1");
}
