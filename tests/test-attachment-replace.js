// Mock tests for attachment-replace.js. Run: node tests/test-attachment-replace.js
// Stubs the phoenix global, loads the plugin, and drives the message action
// through single/multi attachment replacement and cancellation paths.
// This verifies payload assembly only; it does not prove client safety.
"use strict";
const assert = require("assert");
const path = require("path");

let action = null;
let actions = [];
let calls = null;
let chooseQueue = [];
let nativeReplies = {};
let discordHandlers = {};

function reset() {
  calls = { discord: [], native: [], choose: [], toast: [], log: [] };
  chooseQueue = [];
  nativeReplies = {
    pick_file: { ok: true, path: "C:\\tmp\\new.png", filename: "new.png", size: 1234 },
    upload_file: { ok: true, status: 200 },
  };
  discordHandlers = {};
}

global.phoenix = {
  log: {
    info: (m) => calls.log.push(m),
    error: (m) => calls.log.push("ERROR " + m),
  },
  ui: {
    toast: (m) => calls.toast.push(m),
    choose: async (opts) => {
      calls.choose.push(opts);
      return chooseQueue.length ? chooseQueue.shift() : -1;
    },
    addMessageAction: (opts) => { action = opts; actions.push(opts); },
  },
  native: {
    load: async () => 7,
    call: (lib, name, payload) => {
      calls.native.push({ lib, name, payload: JSON.parse(payload) });
      return JSON.stringify(nativeReplies[name]);
    },
  },
  discord: {
    get: async (p) => { calls.discord.push({ method: "GET", path: p }); return discordHandlers.get(p); },
    post: async (p, body) => { calls.discord.push({ method: "POST", path: p, body }); return discordHandlers.post(p, body); },
    patch: async (p, body) => { calls.discord.push({ method: "PATCH", path: p, body }); return discordHandlers.patch(p, body); },
  },
  sleep: async () => {},
};

reset();
const plugin = require(path.join(__dirname, "..", "attachment-replace.js"));
assert.strictEqual(actions.length, 2, "two message actions registered");
assert.deepStrictEqual(actions.map((a) => a.label), ["替換附件…", "新增附件…"]);

// ---- pure payload assembly ----

// single attachment, spoiler + description copied
assert.deepStrictEqual(
  plugin.buildAttachmentsList(
    [{ id: "111", filename: "old.png", description: "說明", is_spoiler: true }],
    "111",
    { id: "999", filename: "new.png", uploaded_filename: "up/new.png" }),
  [{ id: "999", filename: "new.png", uploaded_filename: "up/new.png",
     description: "說明", is_spoiler: true }]);

// multi attachment: order preserved, others kept as {id} only
assert.deepStrictEqual(
  plugin.buildAttachmentsList(
    [{ id: "1", filename: "a.txt" }, { id: "2", filename: "b.png" }, { id: "3", filename: "c.zip" }],
    "2",
    { id: "9", filename: "new.png", uploaded_filename: "up/new.png" }),
  [{ id: "1" },
   { id: "9", filename: "new.png", uploaded_filename: "up/new.png" },
   { id: "3" }]);

// no description/spoiler on old -> none invented on new
const plain = plugin.buildAttachmentsList(
  [{ id: "1", filename: "a.txt" }], "1",
  { id: "9", filename: "b.txt", uploaded_filename: "up/b.txt" });
assert(!("description" in plain[0]) && !("is_spoiler" in plain[0]));

// add list: existing kept as {id}, new appended at end; empty stays single
assert.deepStrictEqual(
  plugin.buildAddAttachmentsList(
    [{ id: "1", filename: "a.txt" }, { id: "2", filename: "b.png" }],
    { id: "9", filename: "new.png", uploaded_filename: "up/new.png" }),
  [{ id: "1" }, { id: "2" },
   { id: "9", filename: "new.png", uploaded_filename: "up/new.png" }]);
assert.deepStrictEqual(
  plugin.buildAddAttachmentsList([], { id: "9", filename: "n", uploaded_filename: "u" }),
  [{ id: "9", filename: "n", uploaded_filename: "u" }]);
assert.strictEqual(plugin.canAddAttachment(
  { currentUserId: "42", message: { author: { id: "42" }, attachments: [] } }), true);
assert.strictEqual(plugin.canAddAttachment(
  { currentUserId: "42", message: { author: { id: "42" },
    attachments: Array.from({ length: 10 }, (_, i) => ({ id: String(i) })) } }), false);
assert.strictEqual(plugin.canAddAttachment(
  { currentUserId: "42", message: { author: { id: "43" }, attachments: [] } }), false);

// slot id is a numeric string
assert(/^\d+$/.test(plugin.slotId(1798298381000, 0.5)));

// visibility: own message with attachments only
const own = { currentUserId: "42", message: { author: { id: "42" }, attachments: [{ id: "1" }] } };
assert.strictEqual(plugin.isOwnMessageWithAttachments(own), true);
assert.strictEqual(plugin.isOwnMessageWithAttachments(
  { currentUserId: "42", message: { author: { id: "43" }, attachments: [{ id: "1" }] } }), false);
assert.strictEqual(plugin.isOwnMessageWithAttachments(
  { currentUserId: "42", message: { author: { id: "42" }, attachments: [] } }), false);
assert.strictEqual(plugin.isOwnMessageWithAttachments({ currentUserId: "42" }), false);

// ---- full flow with mocks ----
// NOTE: DLL_URL is empty in the shipped prototype, so loadNative() throws
// before pick_file. Patch the source in-memory to exercise the rest.
const fs = require("fs");
const src = fs.readFileSync(path.join(__dirname, "..", "attachment-replace.js"), "utf8")
  .replace('const DLL_URL = "";', 'const DLL_URL = "https://example.invalid/dll";')
  .replace('const DLL_SHA256 = "";', 'const DLL_SHA256 = "abc";');
const tmpFile = path.join(__dirname, ".tmp-plugin.js");
fs.writeFileSync(tmpFile, src);
delete require.cache[tmpFile];
reset();
const flow = require(tmpFile);

function okJson(body) { return { ok: true, status: 200, json: () => body }; }

async function run() {
  // 1) multi-attachment replace: pick 2nd, confirm, slot, upload, patch
  reset();
  const message = {
    id: "500", author: { id: "42" },
    attachments: [
      { id: "1", filename: "a.txt", size: 10 },
      { id: "2", filename: "b.png", size: 2048, description: "圖說", is_spoiler: true },
      { id: "3", filename: "c.zip", size: 30 },
    ],
  };
  chooseQueue = [1, 0]; // attachment index 1, then confirm 替換
  discordHandlers = {
    get: () => okJson([message]),
    post: () => okJson({ attachments: [{ id: "999", upload_url: "https://up.invalid/x", upload_filename: "up/new.png" }] }),
    patch: () => okJson({ id: "500" }),
  };
  await flow.onPress({ channelId: "100", messageId: "500", currentUserId: "42", message });
  const methods = calls.discord.map((c) => c.method + " " + c.path);
  assert.deepStrictEqual(methods, [
    "POST /channels/100/attachments",
    "GET /channels/100/messages?around=500&limit=5",
    "PATCH /channels/100/messages/500",
  ]);
  const slotReq = calls.discord[0].body;
  assert.strictEqual(slotReq.files[0].filename, "new.png");
  assert.strictEqual(slotReq.files[0].file_size, 1234);
  assert.strictEqual(slotReq.files[0].is_clip, false);
  assert.deepStrictEqual(calls.native.map((c) => c.name), ["pick_file", "upload_file"]);
  assert.strictEqual(calls.native[1].payload.uploadUrl, "https://up.invalid/x");
  assert.deepStrictEqual(calls.discord[2].body, {
    attachments: [
      { id: "1" },
      { id: "999", filename: "new.png", uploaded_filename: "up/new.png",
        description: "圖說", is_spoiler: true },
      { id: "3" },
    ],
  });
  assert(calls.toast.some((t) => t.includes("附件已替換")));
  assert(calls.log.every((l) => l.startsWith("attachment-replace:")));

  // 2) cancel at confirm: no Discord request at all
  reset();
  chooseQueue = [1]; // 取消
  discordHandlers = {
    get: () => { throw new Error("must not be called"); },
    post: () => { throw new Error("must not be called"); },
    patch: () => { throw new Error("must not be called"); },
  };
  await flow.onPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "42" },
               attachments: [{ id: "1", filename: "old.png", size: 10 }] },
  });
  assert.strictEqual(calls.discord.length, 0, "cancel sends no requests");
  assert.deepStrictEqual(calls.native.map((c) => c.name), ["pick_file"]);

  // 3) cancel file pick: no confirm, no requests
  reset();
  nativeReplies.pick_file = { ok: false, cancelled: true };
  await flow.onPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "42" },
               attachments: [{ id: "1", filename: "old.png", size: 10 }] },
  });
  assert.strictEqual(calls.discord.length, 0);
  assert.strictEqual(calls.choose.length, 0);

  // 4) someone else's message: refused before native/Discord
  reset();
  await flow.onPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "43" },
               attachments: [{ id: "1", filename: "old.png", size: 10 }] },
  });
  assert.strictEqual(calls.discord.length, 0);
  assert.strictEqual(calls.native.length, 0);
  assert(calls.toast.some((t) => t.includes("自己訊息")));

  // 5) target vanished before PATCH: abort, no PATCH sent
  reset();
  chooseQueue = [0];
  discordHandlers = {
    get: () => okJson([{ id: "500", author: { id: "42" }, attachments: [{ id: "77", filename: "other.txt" }] }]),
    post: () => okJson({ attachments: [{ id: "999", upload_url: "https://up.invalid/x", upload_filename: "up/new.png" }] }),
    patch: () => { throw new Error("must not patch"); },
  };
  await flow.onPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "42" },
               attachments: [{ id: "1", filename: "old.png", size: 10 }] },
  });
  assert(!calls.discord.some((c) => c.method === "PATCH"));
  assert(calls.log.some((l) => l.includes("已不在這則訊息上")));

  // 6) re-read fails (403): fall back to cached list, PATCH still sent
  reset();
  chooseQueue = [0];
  discordHandlers = {
    get: () => ({ ok: false, status: 403, json: () => ({}) }),
    post: () => okJson({ attachments: [{ id: "999", upload_url: "https://up.invalid/x", upload_filename: "up/new.png" }] }),
    patch: () => okJson({ id: "500" }),
  };
  await flow.onPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "42" },
               attachments: [{ id: "1", filename: "old.png", size: 10 }] },
  });
  assert(calls.discord.some((c) => c.method === "PATCH"), "fallback patches");
  assert(calls.log.some((l) => l.includes("cached attachment list")));

  // 7) add to a message with attachments: appended, others kept
  reset();
  chooseQueue = [0]; // confirm 新增
  discordHandlers = {
    get: () => okJson([{ id: "500", author: { id: "42" },
      attachments: [{ id: "1", filename: "a.txt" }, { id: "2", filename: "b.png" }] }]),
    post: () => okJson({ attachments: [{ id: "999", upload_url: "https://up.invalid/x", upload_filename: "up/new.png" }] }),
    patch: () => okJson({ id: "500" }),
  };
  await flow.onAddPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "42" },
               attachments: [{ id: "1", filename: "a.txt" }, { id: "2", filename: "b.png" }] },
  });
  assert.deepStrictEqual(calls.discord[2].body, {
    attachments: [{ id: "1" }, { id: "2" },
      { id: "999", filename: "new.png", uploaded_filename: "up/new.png" }],
  });
  assert(calls.toast.some((t) => t.includes("已新增附件")));

  // 8) add to a message with no attachments
  reset();
  chooseQueue = [0];
  discordHandlers = {
    get: () => okJson([{ id: "500", author: { id: "42" }, attachments: [] }]),
    post: () => okJson({ attachments: [{ id: "999", upload_url: "https://up.invalid/x", upload_filename: "up/new.png" }] }),
    patch: () => okJson({ id: "500" }),
  };
  await flow.onAddPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "42" }, attachments: [] },
  });
  assert.deepStrictEqual(calls.discord[2].body, {
    attachments: [{ id: "999", filename: "new.png", uploaded_filename: "up/new.png" }],
  });

  // 9) add at the 10-attachment limit: refused before pick/requests
  reset();
  await flow.onAddPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "42" },
      attachments: Array.from({ length: 10 }, (_, i) => ({ id: String(i), filename: i + ".txt" })) },
  });
  assert.strictEqual(calls.discord.length, 0);
  assert.strictEqual(calls.native.length, 0);
  assert(calls.toast.some((t) => t.includes("上限")));

  // 10) cancel add at confirm: no Discord request
  reset();
  chooseQueue = [1];
  discordHandlers = {
    get: () => { throw new Error("must not be called"); },
    post: () => { throw new Error("must not be called"); },
    patch: () => { throw new Error("must not be called"); },
  };
  await flow.onAddPress({
    channelId: "100", messageId: "500", currentUserId: "42",
    message: { id: "500", author: { id: "42" }, attachments: [] },
  });
  assert.strictEqual(calls.discord.length, 0);

  fs.unlinkSync(tmpFile);
  console.log("all attachment-replace mock tests passed");
}

run().catch((e) => { console.error(e); process.exit(1); });
