import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { splitPoll } from "../src/proxy.ts";
import { FakeCapy, FakePhoton, startProxy, until } from "./fakes.ts";

let photon: FakePhoton;
let capy: FakeCapy;
let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;

beforeEach(async () => {
  photon = new FakePhoton();
  capy = new FakeCapy();
  await Promise.all([photon.start(), capy.start()]);
});

afterEach(async (context) => {
  await proxy?.stop();
  if ("passed" in context && context.passed === false) console.log(proxy?.log());
  proxy = undefined;
  photon.stop();
  capy.stop();
});

async function start(env?: Record<string, string>) {
  proxy = await startProxy(photon, capy, env);
  await until(() => photon.connected && (capy.connected || env?.CAPY_CAPTAIN), "the proxy to connect");
}

const texts = () => photon.sent.filter(({ content }) => content.type === "text").map(({ content }) => content.text);

test("the first message gets a contact card and isn't passed on, the second is", async () => {
  await start();
  photon.receive("hi");
  await until(() => texts().length === 1, "the welcome text");
  assert.match(texts()[0], /I'm Barbara, your Capy Captain/);
  assert.equal(photon.sent[0]!.content.type, "attachment");
  const card = photon.uploads[0]!.toString();
  assert.match(card, /BEGIN:VCARD\r\n[\s\S]*FN:Barbara\r\n[\s\S]*TEL;TYPE=CELL:\+14155550999\r\n[\s\S]*END:VCARD/);
  assert.match(card, /Barbara\.vcf/);
  assert.equal(capy.messages.length, 0);

  photon.receive("ship it");
  await until(() => capy.messages.length === 1, "the second message");
  assert.equal(capy.messages[0].text, "ship it");
});

test("someone with earlier messages isn't welcomed again", async () => {
  photon.receive("from last week");
  await start();
  photon.receive("ship it");
  await until(() => capy.messages.length === 1, "the message");
  assert.equal(photon.sent.length, 0);
});

test("text, photos and voice notes reach the Captain and are marked read", async () => {
  await start({ WELCOME_CARD: "false" });
  const photo = photon.file("photo.heic", "image/heic", Buffer.from("photo bytes"));
  const key = photon.receive({
    type: "group",
    parts: [
      { type: "text", format: "xml", text: "<b>look</b> at this &amp; that" },
      { type: "attachment", attachmentId: photo },
    ],
  });
  const voice = photon.file("note.m4a", "audio/mp4", Buffer.from("voice bytes"));
  photon.receive({ type: "voice", attachmentId: voice });
  await until(() => capy.messages.length === 2, "both messages");

  const [first, second] = capy.messages;
  assert.equal(first.text, "look at this & that");
  assert.equal(first.clientKey, key);
  assert.equal(first.delivery, "steer");
  assert.equal(first.files[0].name, "photo.heic");
  assert.equal(capy.uploads.get(first.files[0].fileId)!.toString(), "photo bytes");
  assert.equal(capy.uploads.get(second.files[0].fileId)!.toString(), "voice bytes");
  await until(() => photon.reads.length === 2, "read receipts");
});

test("a reaction reaches the Captain with the message it's on", async () => {
  await start({ WELCOME_CARD: "false" });
  photon.receive("hello");
  await until(() => capy.messages.length === 1, "the message");
  capy.say("Tests pass.\n\nShall I merge web#12?");
  capy.say("x".repeat(300));
  await until(() => photon.sent.length === 2, "both replies");
  const image = photon.file("tapback.png", "image/png", Buffer.from("png bytes"));
  photon.receive({ type: "reaction", kind: "native", reaction: "like" }, { parent: photon.sent[0]!.id });
  photon.receive({ type: "reaction", reaction: "🎉" }, { parent: photon.sent[1]!.id });
  photon.receive({ type: "reaction", kind: "image", attachmentId: image }, { parent: photon.sent[0]!.id });
  photon.receive({ type: "reaction", reaction: "👀" }, { parent: "pho_msg_00000000000000000000000999" });
  await until(() => capy.messages.length === 5, "the reactions");
  assert.deepEqual(capy.messages.slice(1).map(({ text }) => text), [
    'Reacted with like to: "Tests pass. Shall I merge web#12?"',
    `Reacted with 🎉 to: "${"x".repeat(200)}…"`,
    'Reacted with the attached image to: "Tests pass. Shall I merge web#12?"',
    "Reacted with 👀",
  ]);
  assert.equal(capy.uploads.get(capy.messages[3].files[0].fileId)!.toString(), "png bytes");
});

test("the Captain's messages and files go to the chat that wrote last", async () => {
  capy.say("old news", { createdAt: "2020-01-01T00:00:00Z" });
  await start({ WELCOME_CARD: "false" });
  photon.receive("one", { space: 1 });
  photon.receive("two", { space: 2, from: "+14155550124", platform: "whatsapp" });
  await until(() => capy.messages.length === 2, "both messages");

  capy.say("Running tests", { source: "tool" });
  capy.say("Fixed in [auth.ts](src/auth.ts:42), see [the PR](https://github.com/a/b/pull/1)", {
    file: { name: "shot.png", type: "image/png", bytes: Buffer.from("png bytes") },
  });
  await until(() => photon.sent.length === 2, "the reply and its file");
  const [text, file] = photon.sent;
  assert.equal(text!.content.text, "Fixed in auth.ts, see [the PR](https://github.com/a/b/pull/1)");
  assert.equal(text!.content.format, "markdown");
  assert.ok(text!.spaceId.endsWith("2"));
  assert.equal(file!.content.type, "attachment");
  assert.match(photon.uploads[0]!.toString(), /png bytes/);
});

test("only direct messages from allowed people are passed on", async () => {
  await start({ WELCOME_CARD: "false", ALLOWED_USERS: "+1 (415) 555-0123, me@example.com" });
  photon.receive("stranger", { from: "+14155550000", space: 2 });
  photon.receive("group", { kind: "group", space: 3 });
  photon.receive("another agent", { sender: "agent", space: 4 });
  photon.receive("by number");
  photon.receive("by email", { from: "Me@Example.com", space: 5 });
  photon.receive("opaque", { from: "8412@lid", phoneNumber: "+14155550123", platform: "whatsapp", space: 6 });
  await until(() => capy.messages.length === 3, "the allowed messages");
  assert.deepEqual(capy.messages.map(({ text }) => text), ["by number", "by email", "opaque"]);
  assert.equal(photon.sent.length, 0);
});

test("refused Markdown is sent as plain text, and a refused file becomes a note", async () => {
  await start({ WELCOME_CARD: "false" });
  photon.receive("hello");
  await until(() => capy.messages.length === 1, "the message");
  photon.refuse = (content) => content.format === "markdown" || content.type === "attachment";
  capy.say("Use <div>", { file: { name: "big.mov", type: "video/quicktime", bytes: Buffer.from("x") } });
  await until(() => photon.sent.length === 2, "both texts");
  assert.deepEqual(photon.sent[0]!.content, { type: "text", format: "plain", text: "Use <div>" });
  assert.match(photon.sent[1]!.content.text, /couldn't send big\.mov/);
});

test("a dropped stream resumes without repeating or losing messages", async () => {
  await start({ WELCOME_CARD: "false" });
  photon.receive("hello");
  await until(() => capy.messages.length === 1, "the message");
  capy.say("one");
  await until(() => texts().length === 1, "the first reply");
  capy.dropStreams();
  capy.say("two");
  await until(() => texts().length === 2, "the second reply");
  assert.deepEqual(texts(), ["one", "two"]);
  assert.ok(capy.resumedFrom.at(-1));
});

test("after a restart nothing is replayed, and the last chat is remembered", async () => {
  await start({ WELCOME_CARD: "false" });
  photon.receive("hello", { space: 7 });
  await until(() => capy.messages.length === 1, "the message");
  await proxy!.stop();
  capy.say("while down");
  photon.receive("also while down", { space: 7 });
  await sleep(50);
  await start({ WELCOME_CARD: "false" });
  capy.say("back up");
  await until(() => texts().length === 1, "the new reply");
  assert.deepEqual(texts(), ["back up"]);
  assert.ok(photon.sent[0]!.spaceId.endsWith("7"));
  assert.equal(capy.messages.length, 1);
});

test("a decision the Captain waits on is sent once", async () => {
  await start({ WELCOME_CARD: "false" });
  photon.receive("hello");
  await until(() => capy.messages.length === 1, "the message");
  capy.captains[0].ask = { key: "merge", kind: "conversation", text: "Merge web#12", causeKey: null };
  capy.status("waiting");
  capy.status("idle");
  await until(() => texts().length === 1, "the request");
  capy.say("done");
  await until(() => texts().length === 2, "the next reply");
  assert.match(texts()[0], /Merge web#12[\s\S]*Reply here/);
  assert.equal(texts()[1], "done");
});

test("choices at the end of a message become a poll, and the vote reaches the Captain", async () => {
  await start({ WELCOME_CARD: "false", ALLOWED_USERS: "+14155550123" });
  photon.receive("hello");
  await until(() => capy.messages.length === 1, "the message");
  capy.say("Which limit do you want?\n\n**Poll:**\n- 100 per key\n- **500** per key\n- No limit\n");
  await until(() => photon.sent.length === 2, "the question and its poll");
  assert.deepEqual(texts(), ["Which limit do you want?"]);
  const poll = photon.sent[1]!;
  assert.deepEqual(poll.content, { type: "poll", options: [{ text: "100 per key" }, { text: "500 per key" }, { text: "No limit" }] });

  photon.vote(poll.id, 0);
  photon.vote(poll.id);
  photon.vote(poll.id, 1, 2);
  await until(() => capy.messages.length === 3, "both votes");
  assert.deepEqual(capy.messages.slice(1).map(({ text }) => text), [
    'Voted "100 per key" in the poll: 100 per key / 500 per key / No limit',
    'Voted "500 per key" and "No limit" in the poll: 100 per key / 500 per key / No limit',
  ]);
  assert.notEqual(capy.messages[1].clientKey, capy.messages[2].clientKey);
});

test("choices arrive as a list where polls aren't supported", async () => {
  await start({ WELCOME_CARD: "false" });
  photon.receive("hello", { platform: "whatsapp" });
  await until(() => capy.messages.length === 1, "the message");
  photon.refuse = (content) => content.type === "poll";
  capy.say("Ship it?\n\nPoll:\n- Ship web#12\n- Hold web#12");
  await until(() => texts().length === 2, "the question and the list");
  assert.deepEqual(texts(), ["Ship it?", "- Ship web#12\n- Hold web#12"]);
});

test("only a list of 2 to 12 choices under a poll line at the end is a poll", () => {
  const list = (count: number) => Array.from({ length: count }, (_, n) => `- choice ${n}`).join("\n");
  assert.equal(splitPoll(`Pick\n\nPoll:\n${list(12)}`).choices.length, 12);
  for (const text of [
    "Fixed two bugs:\n- one\n- two",
    "We should run a poll:\n- one\n- two",
    "Poll:\n- only one",
    "Poll:\n- one\n- two\n\nThen I'll start.",
    `Poll:\n${list(13)}`,
  ]) {
    assert.deepEqual(splitPoll(text), { text, choices: [] });
  }
});

test("the sender hears about a failed message or an unknown Captain", async () => {
  await start({ WELCOME_CARD: "false" });
  capy.down = true;
  photon.receive("hello");
  await until(() => texts().length === 1, "the failure note");
  assert.match(texts()[0], /didn't reach me/);
  await proxy!.stop();

  await start({ CAPY_CAPTAIN: "nobody" });
  await until(() => proxy!.log().includes("Barbara (jam_1)"), "the list of Captains in the log");
  photon.receive("hello again");
  await until(() => texts().length === 2, "the setup note");
  assert.match(texts()[1], /CAPY_CAPTAIN doesn't match/);
  assert.doesNotMatch(texts()[1], /Barbara/);
});
