export interface Avatar {
  kind: "preset" | "emoji";
  value: string;
  background: string;
}

export interface Captain {
  id: string;
  name: string;
  avatar: Avatar;
  ask?: { key: string; kind: string; text: string | null };
}

export interface CapyFile {
  fileId: string;
  name: string;
  mediaType: string;
}

export interface CapyMessage {
  id: string;
  source: "user" | "assistant" | "tool";
  text: string;
  createdAt: string;
  attachments?: { file: CapyFile }[];
}

export type StreamFrame =
  | { event: "transcript"; id: string; data: CapyMessage }
  | { event: "status"; data: { status: string } }
  | { event: "error"; data: { code: string } };

/** The parts of the Capy API this proxy uses: https://docs.capy.ai/api-reference/overview */
export class Capy {
  readonly #url: string;
  readonly #auth: { Authorization: string };

  constructor(url: string, apiKey: string) {
    this.#url = url;
    this.#auth = { Authorization: `Bearer ${apiKey}` };
  }

  async listCaptains(): Promise<Captain[]> {
    const captains: Captain[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ limit: "100", ...(cursor && { cursor }) });
      const page = await this.#json<{ items: Captain[]; cursor: string | null }>(`/captains?${query}`);
      captains.push(...page.items);
      cursor = page.cursor;
    } while (cursor);
    return captains;
  }

  getCaptain(id: string): Promise<Captain> {
    return this.#json(`/captains/${encodeURIComponent(id)}`);
  }

  /** `key` makes a repeated send of the same message a no-op. */
  async send(captainId: string, key: string, text: string, files: File[]): Promise<void> {
    const attached = files.length > 0 ? await this.#upload(files) : undefined;
    await this.#json(`/threads/${encodeURIComponent(captainId)}/message`, {
      text,
      files: attached,
      clientKey: key,
      delivery: "steer",
    });
  }

  async download(captainId: string, file: CapyFile): Promise<File> {
    const { url } = await this.#json<{ url: string }>(
      `/threads/${encodeURIComponent(captainId)}/attachments/${encodeURIComponent(file.fileId)}/download`,
    );
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Capy file download answered ${response.status}`);
    return new File([await response.arrayBuffer()], file.name, { type: file.mediaType });
  }

  /** Reads the Captain's live stream until the connection ends. */
  async *stream(captainId: string, after: string | undefined): AsyncGenerator<StreamFrame> {
    const abort = new AbortController();
    // Capy sends a heartbeat every 15 seconds, so a longer silence is a dead connection.
    const watchdog = setTimeout(() => abort.abort(new Error("Capy stream went silent")), 60_000);
    try {
      const response = await this.#fetch(`/threads/${encodeURIComponent(captainId)}/stream`, {
        headers: { Accept: "text/event-stream", ...(after && { "Last-Event-ID": after }) },
        signal: abort.signal,
      });
      let buffer = "";
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        watchdog.refresh();
        buffer += chunk;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop()!;
        for (const block of blocks) {
          const frame = parseFrame(block);
          if (frame) yield frame;
        }
      }
    } finally {
      clearTimeout(watchdog);
      abort.abort();
    }
  }

  async #upload(files: File[]): Promise<{ fileId: string; name: string }[]> {
    const { targets } = await this.#json<{ targets: { fileId: string; url: string }[] }>("/files", {
      files: files.map((file) => ({ name: file.name, mediaType: file.type, sizeBytes: file.size })),
    });
    return Promise.all(
      files.map(async (file, index) => {
        const target = targets[index]!;
        const response = await fetch(target.url, {
          method: "PUT",
          headers: { "Content-Type": file.type },
          body: file,
        });
        if (!response.ok) throw new Error(`Capy file upload answered ${response.status}`);
        return { fileId: target.fileId, name: file.name };
      }),
    );
  }

  async #json<T>(path: string, body?: unknown): Promise<T> {
    const response = await this.#fetch(path, {
      signal: AbortSignal.timeout(30_000),
      ...(body !== undefined && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    return (await response.json()) as T;
  }

  async #fetch(path: string, init: RequestInit): Promise<Response> {
    const response = await fetch(this.#url + path, { ...init, headers: { ...init.headers, ...this.#auth } });
    if (response.ok) return response;
    const problem = (await response.json().catch(() => ({}))) as { _tag?: string };
    throw new Error(`Capy answered ${response.status} ${problem._tag ?? ""}`.trim());
  }
}

function parseFrame(block: string): StreamFrame | undefined {
  const fields = new Map<string, string>();
  for (const line of block.split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) fields.set(line.slice(0, colon), line.slice(colon + 1).trimStart());
  }
  const event = fields.get("event");
  if (event !== "transcript" && event !== "status" && event !== "error") return undefined;
  return { event, id: fields.get("id"), data: JSON.parse(fields.get("data")!) } as StreamFrame;
}
