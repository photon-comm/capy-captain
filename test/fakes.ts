import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Server as SocketServer } from "socket.io";

const id = (prefix: string, n: number) => `pho_${prefix}_${String(n).padStart(26, "0")}`;
export const PROJECT = id("prj", 1);
const LINE = id("usr", 1);
const NOW = "2026-01-01T00:00:00.000Z";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function reply(response: ServerResponse, status: number, body?: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(body === undefined ? "" : JSON.stringify(body));
}

export async function until<T>(read: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const value = read();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export interface InboundOptions {
  from?: string;
  space?: number;
  kind?: string;
  sender?: string;
  content?: unknown;
  platform?: "imessage" | "whatsapp";
  phoneNumber?: string;
  parent?: string;
}

/** Photon's REST API and Socket.IO event stream, as far as the proxy uses them. */
export class FakePhoton {
  url = "";
  sent: { id: string; key: string; spaceId: string; senderId: string; content: any }[] = [];
  uploads: Buffer[] = [];
  reads: string[] = [];
  refuse: (content: any) => boolean = () => false;
  readonly history: any[] = [];
  readonly #outbound = new Map<string, any>();
  readonly #files = new Map<string, { name: string; type: string; bytes: Buffer }>();
  readonly #sockets = new Set<any>();
  #count = 100;
  #seq = 0;
  #server!: Server;

  async start(): Promise<void> {
    this.#server = createServer((request, response) => void this.#handle(request, response));
    this.url = await listen(this.#server);
    const io = new SocketServer(this.#server, {
      path: `/v1/projects/${PROJECT}/events/ws`,
      addTrailingSlash: false,
      transports: ["websocket"],
    });
    io.on("connection", (socket) => {
      socket.on("subscribe", ({ startSeq, apiVersion }: any, ack: (result: unknown) => void) => {
        this.#sockets.add(socket);
        ack({ ok: true, startSeq: startSeq || this.#seq, apiVersion, connectionId: "c1", limits: {} });
      });
      socket.on("disconnect", () => this.#sockets.delete(socket));
    });
  }

  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  get connected(): boolean {
    return this.#sockets.size > 0;
  }

  file(name: string, type: string, bytes: Buffer): string {
    const attachmentId = id("att", ++this.#count);
    this.#files.set(attachmentId, { name, type, bytes });
    return attachmentId;
  }

  /** Records a message and pushes it to anyone listening. Returns its ID. */
  receive(content: string | object, options: InboundOptions = {}): string {
    const { from = "+14155550123", space = 1, kind = "direct", sender = "human", platform = "imessage" } = options;
    const user = (userId: string, handle: string, userKind: string, details = {}) => ({
      id: userId,
      projectId: PROJECT,
      platform,
      handle,
      kind: userKind,
      details,
      metadata: {},
    });
    const message = {
      id: id("msg", ++this.#count),
      projectId: PROJECT,
      platform,
      status: "received",
      space: { id: id("spc", space), projectId: PROJECT, platform, kind, participantIds: [], details: {}, metadata: {} },
      sentBy: user(id("usr", 50 + space), from, sender, options.phoneNumber && { phoneNumber: options.phoneNumber }),
      receivedBy: user(LINE, "+14155550999", "agent"),
      content: typeof content === "string" ? { type: "text", format: "plain", text: content } : content,
      metadata: {},
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
      timestamps: { receivedAt: NOW },
      ...(options.parent && { parentMessageId: options.parent }),
    };
    this.history.push(message);
    this.#push("message.received", message);
    return message.id;
  }

  /** Votes on a poll the proxy sent, as the person it was sent to. No choices takes the vote back. */
  vote(pollId: string, ...choices: number[]): void {
    const poll = this.#outbound.get(pollId);
    const options = poll.content.options.map(({ text }: any, n: number) => ({ id: `option-${n}`, text }));
    const votes = choices.length ? [{ userId: poll.addressedTo.id, optionIds: choices.map((n) => `option-${n}`) }] : [];
    this.#push("message.updated", { ...poll, content: { type: "poll", options, votes } });
  }

  #push(type: string, message: any): void {
    const event = {
      id: id("evt", ++this.#count),
      type,
      apiVersion: "2026-07-01",
      source: `${message.platform}.photon`,
      timestamp: NOW,
      data: { projectId: PROJECT, object: message },
    };
    const seq = ++this.#seq;
    for (const socket of this.#sockets) socket.emit("delivery", event, { seq, replyExpected: false });
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url!, this.url);
    const path = url.pathname.replace(`/v1/projects/${PROJECT}`, "");
    const body = await readBody(request);
    if (request.method === "GET" && path === "/messages") {
      const space = url.searchParams.get("spaceId");
      const items = this.history.filter((message) => !space || message.space.id === space);
      if (url.searchParams.get("order") === "desc") items.reverse();
      return reply(response, 200, { items: items.slice(0, Number(url.searchParams.get("pageSize"))) });
    }
    if (request.method === "POST" && path === "/messages") {
      const { spaceId, senderId, content } = JSON.parse(body.toString());
      if (this.refuse(content)) {
        return reply(response, 422, { type: "about:blank", code: "UNSUPPORTED_CONTENT", title: "No", status: 422 });
      }
      const { receivedBy, sentBy, parentMessageId, ...message } = this.history.at(-1);
      const people = { sentBy: receivedBy, addressedTo: sentBy };
      const status = { status: "dispatched", timestamps: { dispatchedAt: NOW } };
      const outbound = { id: id("msg", ++this.#count), ...people, ...status, content };
      this.sent.push({ id: outbound.id, key: String(request.headers["idempotency-key"]), spaceId, senderId, content });
      this.#outbound.set(outbound.id, { ...message, ...outbound });
      return reply(response, 202, { ...message, ...outbound });
    }
    const messageId = /^\/messages\/(.+)$/.exec(path)?.[1];
    if (messageId) {
      const message = this.#outbound.get(messageId) ?? this.history.find((item) => item.id === messageId);
      if (message) return reply(response, 200, message);
      return reply(response, 404, { type: "about:blank", code: "NOT_FOUND", title: "No", status: 404 });
    }
    if (request.method === "POST" && path === "/attachments") {
      this.uploads.push(body);
      const attachmentId = this.file("upload", "application/octet-stream", body);
      return reply(response, 201, this.#describe(attachmentId));
    }
    if (path.endsWith("/read")) {
      this.reads.push(path.split("/")[2]!);
      return void response.writeHead(204).end();
    }
    const [, , attachmentId, content] = path.split("/");
    const file = this.#files.get(attachmentId ?? "");
    if (!file) return reply(response, 404, { type: "about:blank", code: "NOT_FOUND", title: "No", status: 404 });
    if (content) return void response.writeHead(200, { "Content-Type": file.type }).end(file.bytes);
    return reply(response, 200, this.#describe(attachmentId!));
  }

  #describe(attachmentId: string) {
    const { name, type, bytes } = this.#files.get(attachmentId)!;
    const sizeBytes = bytes.length;
    return { id: attachmentId, projectId: PROJECT, contentType: type, filename: name, sizeBytes, createdAt: NOW, updatedAt: NOW };
  }
}

/** Capy's REST API and thread stream, as far as the proxy uses them. */
export class FakeCapy {
  url = "";
  captains: any[] = [captain("jam_1", "Barbara"), captain("jam_2", "Mobile")];
  messages: any[] = [];
  down = false;
  uploads = new Map<string, Buffer>();
  resumedFrom: (string | undefined)[] = [];
  readonly #declared = new Map<string, { type: string; size: number }>();
  readonly #files = new Map<string, Buffer>();
  readonly #transcript: { id: string; data: any }[] = [];
  readonly #streams = new Set<ServerResponse>();
  #count = 0;
  #server!: Server;

  async start(): Promise<void> {
    this.#server = createServer((request, response) => void this.#handle(request, response));
    this.url = await listen(this.#server);
  }

  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  get connected(): boolean {
    return this.#streams.size > 0;
  }

  say(text: string, options: { source?: string; createdAt?: string; file?: { name: string; type: string; bytes: Buffer } } = {}): void {
    const { source = "assistant", createdAt = new Date().toISOString(), file } = options;
    const eventId = `01J${String(++this.#count).padStart(23, "0")}`;
    const data: any = { id: eventId, source, text, createdAt };
    if (file) {
      const fileId = `file_${this.#count}`;
      this.#files.set(fileId, file.bytes);
      data.attachments = [{ file: { fileId, name: file.name, mediaType: file.type, sizeBytes: file.bytes.length } }];
    }
    this.#transcript.push({ id: eventId, data });
    for (const stream of this.#streams) stream.write(frame("transcript", data, eventId));
  }

  status(status: string): void {
    for (const stream of this.#streams) stream.write(frame("status", { threadId: "jam_1", status }));
  }

  dropStreams(): void {
    for (const stream of this.#streams) stream.destroy();
    this.#streams.clear();
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname } = new URL(request.url!, this.url);
    const body = await readBody(request);
    const upload = /^\/put\/(.+)$/.exec(pathname)?.[1];
    if (upload) {
      const declared = this.#declared.get(upload)!;
      const exact = request.headers["content-type"] === declared.type && body.length === declared.size;
      if (!exact || request.headers.authorization) return reply(response, 403);
      this.uploads.set(upload, body);
      return reply(response, 200);
    }
    const stored = /^\/get\/(.+)$/.exec(pathname)?.[1];
    if (stored) return void response.writeHead(200).end(this.#files.get(stored));
    if (request.headers.authorization !== "Bearer capy_test") return reply(response, 401, { _tag: "capy/Unauthorized" });
    if (pathname === "/captains") return reply(response, 200, { items: this.captains, cursor: null });
    if (pathname.startsWith("/captains/")) {
      return reply(response, 200, this.captains.find((item) => pathname.endsWith(item.id)));
    }
    if (pathname === "/files") {
      const targets = JSON.parse(body.toString()).files.map((file: any) => {
        const fileId = `up_${++this.#count}`;
        this.#declared.set(fileId, { type: file.mediaType, size: file.sizeBytes });
        return { fileId, url: `${this.url}/put/${fileId}`, expiresAt: NOW };
      });
      return reply(response, 200, { targets });
    }
    if (pathname.endsWith("/message")) {
      if (this.down) return reply(response, 503, { _tag: "capy/Unavailable" });
      this.messages.push(JSON.parse(body.toString()));
      return reply(response, 200, { id: "01J0000000000", deduped: false });
    }
    if (pathname.endsWith("/download")) {
      return reply(response, 200, { url: `${this.url}/get/${pathname.split("/").at(-2)}`, expiresAt: NOW });
    }
    const after = request.headers["last-event-id"] as string | undefined;
    this.resumedFrom.push(after);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(`${frame("status", { threadId: "jam_1", status: "idle" })}retry: 2000\n\n`);
    for (const { id: eventId, data } of this.#transcript) {
      if (!after || eventId > after) response.write(frame("transcript", data, eventId));
    }
    this.#streams.add(response);
    response.on("close", () => this.#streams.delete(response));
  }
}

function captain(captainId: string, name: string) {
  return { id: captainId, name, avatar: { kind: "emoji", value: "🌙", background: "#ffffff" } };
}

function frame(event: string, data: unknown, eventId?: string): string {
  return `${eventId ? `id: ${eventId}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Runs the real entry point against the fakes. */
export async function startProxy(photon: FakePhoton, capy: FakeCapy, env: Record<string, string> = {}) {
  const child: ChildProcess = spawn(process.execPath, ["src/index.ts"], {
    env: {
      PATH: process.env.PATH,
      PHOTON_PROJECT_ID: PROJECT,
      PHOTON_API_KEY: "pho_sk_test",
      PHOTON_API_URL: photon.url,
      CAPY_API_KEY: "capy_test",
      CAPY_API_URL: capy.url,
      CAPY_CAPTAIN: "barbara",
      ...env,
    },
  });
  let log = "";
  child.stdout!.on("data", (chunk) => (log += chunk));
  child.stderr!.on("data", (chunk) => (log += chunk));
  return {
    log: () => log,
    async stop() {
      child.kill();
      if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
      await until(() => !photon.connected && !capy.connected, "both streams to close");
    },
  };
}
