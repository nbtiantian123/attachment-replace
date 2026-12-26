# attachment-replace（Sunbird 插件 0.2.0）

右鍵自己訊息有兩個動作：

- 「替換附件…」→（多附件時先選要換哪個）→ 選本機新檔案 → 確認 →
  舊附件被新檔案原地替換：位置順序、說明文字（description）、
  劇透（spoiler）狀態保留，訊息文字不動。
- 「新增附件…」→ 選本機檔案 → 確認 → 新附件加到訊息附件最後
  （原本沒有附件的訊息也可以；上限 10 個，達上限時選單列不顯示）。

## 組成

- `attachment-replace.js` — Sunbird JS 插件。權限 `discord-read discord-write native`
  （讀訊息、POST 上傳槽＋PATCH 訊息、載入 native DLL）。負責所有帶
  session 的 Discord 請求。
- `native/` — Rust native DLL（Windows x86_64），兩個匯出：
  `pick_file`（開選檔對話框，回報 path/filename/size）、
  `upload_file`（把檔案 PUT 到 Discord 的預簽名 `upload_url`）。
  DLL 不接觸帳號 token；上傳網址是 JS 取得後交給它的簽名 CDN 網址。
- `tests/test-attachment-replace.js` — Node mock 測試（payload 組裝與
  取消路徑），`node tests/test-attachment-replace.js`。

為什麼需要 DLL：Sunbird JS 插件讀不到本機檔案（`files` 權限只能存檔），
唯一能選檔的 slash command 附件選項在本使用者客戶端輸入即閃退，故不用。

多附件選擇用 `phoenix.ui.choose` 對話框列檔名，不用右鍵子選單：
`addMessageAction` 的 `children` 是註冊時就定死的靜態標籤，塞不進
每則訊息不同的附件檔名。

## DLL 託管

DLL 託管在 GitHub Release：
<https://github.com/nbtiantian123/attachment-replace/releases/tag/v0.1.0>
（asset `attachment-replace-native.dll`，3,571,712 bytes，SHA-256
`d0af3a303e6f97ba374e01715aadafcf40cd61dc98c2ee87ebc0ba6da576b9a7`，
已填入 `attachment-replace.js` 開頭的 `DLL_URL` / `DLL_SHA256`）。
重編 DLL 後要換新網址＋新 hash，且先上傳新 DLL、再安裝新 JS，
順序反了 hash 驗證會失敗。

## 安裝

1. Sunbird 設定 → 插件 → 從檔案安裝 `attachment-replace.js`。
2. 啟用時接受 `native` 警告對話框（native 程式碼在 Discord 程序內
   執行，有檔案存取能力；原始碼在 `native/`，可自行檢視/重編，
   自編 DLL 的 hash 不同，需自己的網址＋hash）。
3. 第一次使用會下載並快取 DLL。
4. 僅桌面 Windows；手機/Android 不支援（DLL 是 Windows x86_64）。

## 測試步驟（首次務必用可丟棄的測試訊息）

替換是破壞性的：舊附件永久移除、救不回，附件連結改變，訊息出現
「已編輯」。2026-12-26 已在 Phoenix 使用者 session 實測成功
（0.1.1；0.1.0 卡在單則訊息 GET 回 403，見版本紀錄）。

1. 在私人頻道或 DM 發一則只有一個小圖片附件的測試訊息。
2. 右鍵 →「替換附件…」→ 選另一張小圖 → 確認對話框按「替換」。
3. 預期：圖片換掉、訊息位置不變、出現「已編輯」。
4. 再測多附件訊息（2–3 個附件）換中間那個，確認其他附件與順序不變；
   劇透附件換完仍是劇透。
5. 失敗時看 Sunbird console 的 `attachment-replace:` log，
   最後一行指出卡在哪一層（選檔／上傳槽／PUT／PATCH）。
6. 停用或移除插件即可完全停用；已替換的附件不會還原。

注意：選檔與上傳是同步 native 呼叫（跟 chat-export 渲染同模式），
上傳大檔案期間插件執行緒會被佔住；檔案大小受 Nitro 與頻道附件
權限限制，超限會在上傳槽或 PATCH 階段被 Discord 拒絕並顯示 log。

## 限制

- 只能替換自己訊息的附件（管理員也不能換別人的）。
- 訊息未被 Phoenix 快取時選單列不顯示（`visible` 需要快取的訊息
  判斷作者與附件）。
- 不處理貼圖、embed 圖片、Components V2 以 `attachment://` 引用的
  檔案（換名後引用可能失效）。
- 一次換或加一個附件；不支援刪除附件。

## 建置 DLL

- Muse VM 交叉編譯：`cd native && cargo build --release --target x86_64-pc-windows-gnu`
  （`.cargo/config.toml` 指到 chat-export 旁的 mingw 工具鏈）。
- Windows 本機（MSVC）：刪掉 `native/.cargo/config.toml` 後
  `cargo build --release`。
- 產物 `target/.../attachment_replace_native.dll` 複製為
  `native/dist/attachment-replace-native.dll`。

## 版本紀錄

- 0.2.0：新增「新增附件…」：把本機檔案加到自己訊息的附件最後
  （無附件訊息也可，上限 10 個）。DLL 不變。
  Add "Add attachment…": append a local file to your own message
  (works on messages without attachments; 10 max). DLL unchanged.

- 0.1.1：修正上傳後讀取訊息被拒（單則訊息 GET 對使用者 session 回
  403），改從訊息清單重讀，讀不到時用選單的快取清單繼續。DLL 不變。
  Fix the post-upload message re-read being rejected (single-message
  GET returns 403 for user sessions); re-read via the message list and
  fall back to the cached list. DLL unchanged.

- 0.1.0：原型。訊息選單替換單一附件（多附件先選），保留順序/說明/劇透，
  執行前確認。
  Prototype: replace one attachment from the message menu (pick first when
  several), keeping order/description/spoiler, with confirmation.
