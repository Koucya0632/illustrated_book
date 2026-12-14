# 發佈場面

場面在 tuji-ios 的 `scenes/` 裡改（寫法見那邊的 `scripts/scenes/README.md`），用這裡的指令送上伺服器。為什麼這樣做，見父 repo 的 `docs/adr/0006-scenes-are-published-from-the-server.md`。

## 一次發佈

1. 在 tuji-ios 改 `scenes/<id>.json`，`revision` 加 1；台詞有改就重錄音檔。
2. `npm run scenes -- push <id>`。會先跑場面的檢查，過了才上傳、存成草稿，印出 `<id> r2 1a2b3c4d`。
3. 請使用者在「Tuji 開發」版看。場面頁標題下面會寫「草稿 r2 · 1a2b3c4d」，代碼要跟上一步一樣。
4. 使用者說可以，才 `npm run scenes -- publish <id>@1a2b3c4d`。草稿在他看過之後又改過，代碼就對不上，不會發佈。
5. 約 2 分鐘後伺服器換好。App 打開或回到前景時才會檢查，而且最多 15 分鐘查一次。

發佈後發現有錯：先 `npm run scenes -- rollback <id>`，再告訴使用者。

- 退回會用掉一個版本號，而 `scenes/<id>.json` 裡還是壞掉的內容。改好之後，版本號要照 `push` 說的下一號填。
- 退回只換場面的內容，不換分組。
- 分組用的是最後一次 `push` 那份 `index.json`，跟著場面一起發佈，不在代碼裡。`publish` 會把分組的變化印出來，有動到就一起跟使用者說。`index.json` 沒列到任何一個已發佈的場面時，不會發佈。

## 指令

| 指令 | 做什麼 |
| --- | --- |
| `npm run scenes -- status` | 每個場面已發佈的版本與草稿，含代碼 |
| `npm run scenes -- push <id…>` | 檢查、上傳、存草稿。同一個場面再推一次就蓋掉舊草稿 |
| `npm run scenes -- publish <id>@<代碼>…` | 發佈。有一個不對，全部都不發佈。分組也一起換成草稿的 |
| `npm run scenes -- rollback <id>` | 用更大的版本號重新發佈前一版。沒有前一版的新場面會下架；App 內建的場面不能下架 |
| `npm run scenes -- import-bundled` | 把 App 內建的 22 個場面匯入成第 1 版。只跑一次 |
| `npm run scenes -- push-unsupported` | 放一個 App 不支援的草稿，測 App 會不會略過。它發佈不了 |

`--ios <路徑>` 指定 tuji-ios 的位置，沒寫就用 `../tuji-ios`。指令讀 `.env.local`，資料庫和儲存區都是正式站的。

會被擋下來的情況：檢查沒過、缺音檔或圖片、台詞改了沒重錄、版本號不是下一號、場面沒列在 `index.json` 的任何一組、新背景不是 2:3 或沒附位置、新道具沒附三語名稱、內建的圖片換了內容卻沿用舊檔名。

## 設定

| 環境變數 | 說明 |
| --- | --- |
| `SCENE_DRAFT_USER_IDS` | 看得到草稿的帳號 id，逗號分隔。沒設就沒有人看得到。設在 Cloud Run 服務上，不寫進 repo |

App 支援新的題型後，把它的 `schemaVersion` 加進 `lib/scenes/releases.ts` 的 `PUBLISHABLE_SCHEMAS`，才發佈得了。舊版 App 會略過看不懂的場面。
