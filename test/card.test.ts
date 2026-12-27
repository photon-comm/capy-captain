import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { contactCard, fillBackground } from "../src/card.ts";

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  const crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

test("transparent palette colors take the avatar's background", () => {
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  const header = chunk("IHDR", Buffer.from("00000001000000010803000000", "hex"));
  const pixels = chunk("IDAT", deflateSync(Buffer.from([0, 0])));
  const end = chunk("IEND", Buffer.alloc(0));
  const png = Buffer.concat([
    signature,
    header,
    chunk("PLTE", Buffer.from([0, 0, 0, 200, 100, 50])),
    chunk("tRNS", Buffer.from([0])),
    pixels,
    end,
  ]);
  const expected = Buffer.concat([signature, header, chunk("PLTE", Buffer.from([255, 0, 16, 200, 100, 50])), pixels, end]);
  assert.deepEqual(fillBackground(png, "#ff0010"), expected);
});

test("names are escaped in the card and cleaned up in its file name", async () => {
  const card = await contactCard("Ops; On/Call", "+14155550999", { kind: "emoji", value: "🌙", background: "#fff" });
  assert.equal(card.name, "Ops OnCall.vcf");
  assert.match(await card.text(), /FN:Ops\\; On\/Call\r\n/);
});
