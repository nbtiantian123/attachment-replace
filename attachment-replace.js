// @name attachment-replace
// @description Replace a single attachment on your own message, or add a new one: right-click the message, choose a local file (native library), and the attachment is swapped in place (keeping order, description and spoiler state) or appended.
// @version 0.2.0
// @author Muse 貞德
// @permissions discord-read discord-write native
"use strict";
(() => {
  // ===== FILL AFTER HOSTING THE DLL =====
  // Sunbird native.load downloads the DLL from an https URL and verifies its
  // SHA-256 (downloads over 67108864 bytes are rejected; this DLL is far
  // smaller). Host native/dist/attachment-replace-native.dll (e.g. a GitHub
  // Release asset), then fill the URL and the SHA-256 printed in README.md.
  // Until then the menu row explains that hosting is not set up yet.
  const DLL_URL = "https://github.com/nbtiantian123/attachment-replace/releases/download/v0.1.0/attachment-replace-native.dll";
  const DLL_SHA256 = "d0af3a303e6f97ba374e01715aadafcf40cd61dc98c2ee87ebc0ba6da576b9a7";
  // ======================================

  let nativeLib = null;

  function log(msg) {
    try { phoenix.log.info("attachment-replace: " + msg); } catch (e) { /* logger must not kill the flow */ }
  }
  function logError(msg) {
    try { phoenix.log.error("attachment-replace: " + msg); } catch (e) { /* see log() */ }
  }
  function toast(msg) {
    try { phoenix.ui.toast(msg); } catch (e) { logError("toast failed: " + (e && e.message)); }
  }

  // ---- pure payload assembly (unit-tested in tests/) ----

  // Build the PATCH attachments list: every existing attachment stays as
  // {id} except the target, which is replaced in place by the freshly
  // uploaded file. Discord keeps only what is listed, so omitting one here
  // would delete it. The old attachment's description / spoiler state are
  // copied onto the new file.
  function buildAttachmentsList(existing, targetId, uploaded) {
    return (existing || []).map((a) => {
      if (String(a.id) !== String(targetId)) return { id: String(a.id) };
      const entry = {
        id: String(uploaded.id),
        filename: uploaded.filename,
        uploaded_filename: uploaded.uploaded_filename,
      };
      if (a.description) entry.description = a.description;
      if (a.is_spoiler) entry.is_spoiler = true;
      return entry;
    });
  }

  const MAX_ATTACHMENTS = 10;

  // Build the PATCH list for adding: every existing attachment stays as
  // {id}, the freshly uploaded file is appended at the end.
  function buildAddAttachmentsList(existing, uploaded) {
    return (existing || []).map((a) => ({ id: String(a.id) })).concat([{
      id: String(uploaded.id),
      filename: uploaded.filename,
      uploaded_filename: uploaded.uploaded_filename,
    }]);
  }

  // Snowflake-shaped id for the upload slot, like the client generates.
  function slotId(nowMs, rand) {
    const ms = BigInt(Math.max(0, Math.floor(nowMs) - 1420070400000));
    const inc = BigInt(Math.floor(rand * 4096) & 0xfff);
    return String((ms << 22n) | inc);
  }

  function isOwnMessage(ctx) {
    const msg = ctx && ctx.message;
    if (!msg || !ctx.currentUserId) return false;
    return !!(msg.author && String(msg.author.id) === String(ctx.currentUserId));
  }

  function isOwnMessageWithAttachments(ctx) {
    if (!isOwnMessage(ctx)) return false;
    const atts = ctx.message.attachments;
    return Array.isArray(atts) && atts.length > 0;
  }

  function canAddAttachment(ctx) {
    if (!isOwnMessage(ctx)) return false;
    const atts = ctx.message.attachments;
    return !Array.isArray(atts) || atts.length < MAX_ATTACHMENTS;
  }

  // ---- flow ----

  async function loadNative() {
    if (nativeLib !== null) return nativeLib;
    if (!DLL_URL || !DLL_SHA256) {
      throw new Error("DLL 尚未託管：先把 DLL 上傳到 https 位置並填入插件開頭的 DLL_URL / DLL_SHA256");
    }
    log("loading native library");
    nativeLib = await phoenix.native.load(DLL_URL, DLL_SHA256);
    log("native library loaded, id=" + nativeLib);
    return nativeLib;
  }

  function nativeCall(lib, name, payload) {
    const reply = phoenix.native.call(lib, name, JSON.stringify(payload || {}));
    log(name + " reply " + reply);
    return JSON.parse(reply || "{}");
  }

  // Single-message GET is bot-only: a user session gets HTTP 403 (seen
  // on-client 2026-12-26, after the upload had already succeeded). Read
  // through the message list around the target instead, and return null
  // on any failure so callers can fall back to the cached message.
  async function fetchMessage(channelId, messageId) {
    try {
      const res = await phoenix.discord.get(
        "/channels/" + channelId + "/messages?around=" + messageId + "&limit=5");
      if (!res.ok) {
        log("re-read message list failed (HTTP " + res.status + ")");
        return null;
      }
      const list = res.json();
      if (!Array.isArray(list)) return null;
      return list.find((m) => String(m.id) === String(messageId)) || null;
    } catch (e) {
      log("re-read message failed: " + (e && e.message));
      return null;
    }
  }

  async function editAttachments(ctx, mode, target) {
    const channelId = ctx.channelId;
    const messageId = ctx.messageId;
    log("start mode=" + mode + " message=" + messageId +
      (target ? " target=" + target.id + " (" + target.filename + ")" : ""));

    const lib = await loadNative();

    const picked = nativeCall(lib, "pick_file", {});
    if (!picked.ok) {
      if (picked.cancelled) { log("file pick cancelled"); return; }
      throw new Error("選檔失敗：" + (picked.error || "unknown"));
    }
    log("picked " + picked.filename + " (" + picked.size + " bytes)");

    // Confirm before any Discord request is sent. Replacing is
    // destructive; adding only appends, but still edits the message.
    const choice = await phoenix.ui.choose(mode === "replace" ? {
      title: "替換附件",
      message: "將以「" + picked.filename + "」替換「" + target.filename +
        "」。舊附件會被永久移除，無法復原；訊息會顯示「已編輯」，附件連結也會改變。",
      options: ["替換", "取消"],
    } : {
      title: "新增附件",
      message: "將把「" + picked.filename + "」加到這則訊息的附件最後。" +
        "訊息會顯示「已編輯」。",
      options: ["新增", "取消"],
    });
    if (choice !== 0) { log("confirm cancelled"); return; }

    log("requesting upload slot");
    const slotRes = await phoenix.discord.post(
      "/channels/" + channelId + "/attachments",
      { files: [{
        filename: picked.filename,
        file_size: picked.size,
        id: slotId(Date.now(), Math.random()),
        is_clip: false,
      }] });
    if (!slotRes.ok) {
      throw new Error("取得上傳位置失敗（HTTP " + slotRes.status + "）");
    }
    const slotBody = slotRes.json() || {};
    const slot = (slotBody.attachments || [])[0];
    if (!slot || !slot.upload_url || !slot.upload_filename) {
      throw new Error("上傳位置回應格式不符");
    }
    log("upload slot id=" + slot.id);

    const uploaded = nativeCall(lib, "upload_file", {
      path: picked.path,
      uploadUrl: slot.upload_url,
    });
    if (!uploaded.ok) {
      throw new Error("上傳新檔案失敗：" + (uploaded.error || "unknown"));
    }
    log("upload done, HTTP " + uploaded.status);

    // Re-read the message so attachments added/removed since the menu
    // opened are not silently dropped by a stale list.
    const fresh = await fetchMessage(channelId, messageId);
    if (!fresh) log("using cached attachment list from the menu");
    const existing = (fresh && fresh.attachments) ||
      (ctx.message && ctx.message.attachments) || [];
    const uploadedEntry = {
      id: slot.id,
      filename: picked.filename,
      uploaded_filename: slot.upload_filename,
    };
    let attachments;
    if (mode === "replace") {
      if (!existing.some((a) => String(a.id) === String(target.id))) {
        throw new Error("原附件已不在這則訊息上，已中止（新檔案未掛上）");
      }
      attachments = buildAttachmentsList(existing, target.id, uploadedEntry);
    } else {
      if (existing.length >= MAX_ATTACHMENTS) {
        throw new Error("附件已達上限 " + MAX_ATTACHMENTS + " 個，已中止（新檔案未掛上）");
      }
      attachments = buildAddAttachmentsList(existing, uploadedEntry);
    }
    log("patching attachments " + JSON.stringify(attachments.map((a) => a.id)));

    const patchRes = await phoenix.discord.patch(
      "/channels/" + channelId + "/messages/" + messageId,
      { attachments });
    if (!patchRes.ok) {
      throw new Error("替換失敗（HTTP " + patchRes.status + "）");
    }
    log("done");
    toast(mode === "replace"
      ? "附件已替換為 " + picked.filename
      : "已新增附件 " + picked.filename);
  }

  async function onReplacePress(ctx) {
    try {
      if (!phoenix.native) {
        toast("native 權限還沒接受：重新啟用插件並在警告對話框按接受");
        log("phoenix.native missing (not accepted yet)");
        return;
      }
      let msg = ctx.message;
      if (!msg) msg = await fetchMessage(ctx.channelId, ctx.messageId);
      if (!msg || !msg.author ||
          String(msg.author.id) !== String(ctx.currentUserId)) {
        toast("只能替換自己訊息的附件");
        log("not own message, abort");
        return;
      }
      const attachments = msg.attachments || [];
      if (attachments.length === 0) {
        toast("這則訊息沒有附件");
        return;
      }
      let target = attachments[0];
      if (attachments.length > 1) {
        // addMessageAction children are registered once with static labels,
        // so per-message attachment names cannot go in a submenu; a chooser
        // dialog lists the actual filenames instead.
        const idx = await phoenix.ui.choose({
          title: "要替換哪個附件？",
          options: attachments.map((a) =>
            a.filename + "（" + Math.max(1, Math.round((a.size || 0) / 1024)) + " KB）"),
        });
        if (idx < 0 || idx >= attachments.length) {
          log("attachment pick cancelled");
          return;
        }
        target = attachments[idx];
      }
      await editAttachments(ctx, "replace", target);
    } catch (e) {
      logError(String(e && e.message || e));
      toast("替換附件失敗，看 console 的 attachment-replace log");
    }
  }

  async function onAddPress(ctx) {
    try {
      if (!phoenix.native) {
        toast("native 權限還沒接受：重新啟用插件並在警告對話框按接受");
        log("phoenix.native missing (not accepted yet)");
        return;
      }
      let msg = ctx.message;
      if (!msg) msg = await fetchMessage(ctx.channelId, ctx.messageId);
      if (!msg || !msg.author ||
          String(msg.author.id) !== String(ctx.currentUserId)) {
        toast("只能替換自己訊息的附件");
        log("not own message, abort");
        return;
      }
      if ((msg.attachments || []).length >= MAX_ATTACHMENTS) {
        toast("附件已達上限 " + MAX_ATTACHMENTS + " 個");
        log("attachment limit reached, abort");
        return;
      }
      await editAttachments(
        Object.assign({}, ctx, { message: msg }), "add", null);
    } catch (e) {
      logError(String(e && e.message || e));
      toast("新增附件失敗，看 console 的 attachment-replace log");
    }
  }

  if (typeof phoenix !== "undefined" && phoenix.ui && phoenix.ui.addMessageAction) {
    phoenix.ui.addMessageAction({
      label: "替換附件…",
      visible(ctx) {
        try { return isOwnMessageWithAttachments(ctx); }
        catch (e) { logError("visible failed: " + (e && e.message)); return false; }
      },
      onPress: onReplacePress,
    });
    phoenix.ui.addMessageAction({
      label: "新增附件…",
      visible(ctx) {
        try { return canAddAttachment(ctx); }
        catch (e) { logError("visible failed: " + (e && e.message)); return false; }
      },
      onPress: onAddPress,
    });
    log("loaded");
  }

  // Node mock tests only; undefined in QuickJS.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      buildAttachmentsList, buildAddAttachmentsList, slotId,
      isOwnMessageWithAttachments, canAddAttachment,
      onPress: onReplacePress, onAddPress, MAX_ATTACHMENTS,
    };
  }
})();
