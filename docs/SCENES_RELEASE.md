# 發佈場面

場面在 tuji-ios 的 `scenes/` 裡改（寫法見那邊的 `scripts/scenes/README.md`），用這裡的指令送上伺服器。為什麼這樣做，見父 repo 的 `docs/adr/0006-scenes-are-published-from-the-server.md`。

## 一次發佈

1. 在 tuji-ios 改 `scenes/<id>.json`，`revision` 加 1；台詞有改就重錄音檔。
2. `npm run scenes -- push <id>`。會先跑場面的檢查，過了才上傳、存成草稿，印出 `<id> r2 1a2b3c4d`。
3. 請使用者在「Tuji 開發」版看。場面清單最上面會寫「草稿目錄 r12 · 5e6f7a8b」，這是整份草稿目錄的代碼：每個場面的版本、分組、順序都算在裡面。還在下載時寫「下載中」，等它換成代碼。App 只顯示目前地區的場面，但代碼包含每個地區的草稿，所以別的地區也有草稿時，代碼後面會寫「· 澳洲也有草稿」。請使用者先切到那個地區看過；問代碼之前，先跑 `npm run scenes -- status`，把這次會一起發出去的每份草稿（每個地區）列給使用者。
4. 使用者說可以，才 `npm run scenes -- publish 5e6f7a8b`。發佈的是整份目錄，公開目錄會變得跟使用者看到的一樣；不能只發一部分。草稿目錄在使用者看過之後又改過（又推了一次、退回了別的場面），代碼就對不上，不會發佈。
5. 約 2 分鐘後伺服器換好。App 打開或回到前景時才會檢查，而且最多 15 分鐘查一次。

不要的草稿用 `npm run scenes -- discard <id>` 丟掉，只有它用到的檔案會一起從儲存區刪掉。`push-unsupported` 的測試草稿看完就要丟，不然整份目錄發不出去。

發佈後發現有錯：先 `npm run scenes -- rollback <id>`，再告訴使用者。

- 退回會用掉一個版本號，而 `scenes/<id>.json` 裡還是壞掉的內容。改好之後，版本號要照 `push` 說的下一號填。
- 退回只換場面的內容，不換分組。
- 分組用的是最後一次 `push` 那份 `index.json`，算在代碼裡，跟著目錄一起發佈。`publish` 會把分組的變化印出來。`index.json` 沒列到任何一個已發佈的場面時，不會發佈。

## 指令

| 指令 | 做什麼 |
| --- | --- |
| `npm run scenes -- status` | 每個場面已發佈的版本與草稿，含代碼 |
| `npm run scenes -- push <id…>` | 檢查、上傳、存草稿。同一個場面再推一次就蓋掉舊草稿 |
| `npm run scenes -- publish <代碼>` | 發佈整份草稿目錄：每份草稿、分組、順序。代碼是「Tuji 開發」版清單最上面那個 |
| `npm run scenes -- rollback <id>` | 用更大的版本號重新發佈前一版。沒有前一版的新場面會下架；App 內建的場面不能下架 |
| `npm run scenes -- discard <id>` | 丟掉草稿，刪掉只有它用到的檔案 |
| `npm run scenes -- import-bundled` | 把 App 內建的 22 個場面匯入成第 1 版。只跑一次 |
| `npm run scenes -- push-unsupported` | 放一個 App 不支援的草稿，測 App 會不會略過。它發佈不了 |

`--ios <路徑>` 指定 tuji-ios 的位置，沒寫就用 `../tuji-ios`。指令讀 `.env.local`，資料庫和儲存區都是正式站的。

會被擋下來的情況：檢查沒過、缺音檔或圖片、台詞改了沒重錄、版本號不是下一號、場面沒列在 `index.json` 的任何一組、新背景不是 2:3 或沒附位置、新道具沒附三語名稱、新圖片沒寫授權來源、內建的圖片換了內容卻沿用舊檔名。

新圖片在 `images/index.json` 裡要寫 `source`：照片從哪裡來、可以這樣用的依據（網址、授權方式，或「自己拍的」）。App 不會讀到它。音檔都是 TTS，不用寫。

## 目錄序號

兩份目錄（已發佈、草稿）各有一個序號，每次改動加 1，App 只收比手上大的。資料庫從備份還原後，序號可能比手機上的小，手機就會一直不收新目錄。還原後馬上在資料庫跑：

```sql
UPDATE scene_index SET revision = revision + 1000;
```

## 設定

| 環境變數 | 說明 |
| --- | --- |
| `SCENE_DRAFT_USER_IDS` | 看得到草稿的帳號 id，逗號分隔。沒設就沒有人看得到。設在 Cloud Run 服務上，不寫進 repo |

App 支援新的題型後，把它的 `schemaVersion` 加進 `lib/scenes/releases.ts` 的 `PUBLISHABLE_SCHEMAS`，才發佈得了。舊版 App 會略過看不懂的場面。

目的地另受 `PUBLISHABLE_DESTINATIONS` 限制，目前只允許日本；澳洲稿件可保留為草稿，但不得發布、直接匯入為已發布，或透過回滾重新發布。混有澳洲草稿的整批發布會被拒絕，日本草稿也不會部分發布；既有場面仍可按原規則下架。澳洲必須等雙端學英文場面及該批內容、素材的發布條件完成，另行審查後才能擴充目的地清單。目的地限制與格式限制互相獨立，加入目的地不會自動開放 schema 4。
