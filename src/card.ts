import { crc32 } from "node:zlib";
import type { Avatar } from "./capy.ts";

/** Builds a contact card with the Captain's name, picture and the line's number. */
export async function contactCard(name: string, phoneNumber: string, avatar: Avatar): Promise<File> {
  const photo = await loadPhoto(avatar).catch((error: Error) => {
    console.error(`The contact card has no picture: ${error.message}`);
    return undefined;
  });
  const escaped = name.replace(/[\\;,]/g, "\\$&").replace(/\s+/g, " ");
  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `N:;${escaped};;;`,
    `FN:${escaped}`,
    `TEL;TYPE=CELL:${phoneNumber}`,
    ...(photo ? [`PHOTO;ENCODING=b;TYPE=PNG:${photo.toString("base64")}`] : []),
    "END:VCARD",
  ];
  // vCard lines are at most 75 bytes. A continuation starts with a space.
  const folded = lines.map((line) => line.replace(/[!-~]{74}(?=.)/g, "$&\r\n "));
  return new File([folded.join("\r\n") + "\r\n"], `${name.replace(/[^\p{L}\p{N} _-]/gu, "") || "Captain"}.vcf`, {
    type: "text/vcard",
  });
}

/** Capy serves its preset avatars here. The API returns only their names, and emoji avatars have no picture. */
async function loadPhoto(avatar: Avatar): Promise<Buffer | undefined> {
  if (avatar.kind !== "preset") return undefined;
  const response = await fetch(`https://capy.ai/avatars/${encodeURIComponent(avatar.value)}.png`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("image/png")) {
    throw new Error(`Capy answered ${response.status} for ${avatar.value}`);
  }
  return fillBackground(Buffer.from(await response.arrayBuffer()), avatar.background);
}

/**
 * Preset avatars are palette PNGs with a transparent background, which some viewers show as black.
 * Blending the palette with the avatar's background color fixes that without decoding the image.
 */
export function fillBackground(png: Buffer, color: string): Buffer {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1] ?? "e8eefc";
  const background = Buffer.from(hex, "hex");
  const chunks: { type: string; data: Buffer }[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    chunks.push({ type: png.toString("latin1", at + 4, at + 8), data: png.subarray(at + 8, at + 8 + length) });
    at += length + 12;
  }
  const palette = chunks.find((chunk) => chunk.type === "PLTE");
  const alpha = chunks.find((chunk) => chunk.type === "tRNS")?.data;
  if (!palette || !alpha) return png;
  palette.data = Buffer.from(
    palette.data.map((value, index) => {
      const opacity = (alpha[Math.floor(index / 3)] ?? 255) / 255;
      return Math.round(value * opacity + background[index % 3]! * (1 - opacity));
    }),
  );
  const encoded = chunks
    .filter((chunk) => chunk.type !== "tRNS")
    .map(({ type, data }) => {
      const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
      const chunk = Buffer.alloc(body.length + 8);
      chunk.writeUInt32BE(data.length, 0);
      body.copy(chunk, 4);
      chunk.writeUInt32BE(crc32(body), body.length + 4);
      return chunk;
    });
  return Buffer.concat([png.subarray(0, 8), ...encoded]);
}
