# 工作批上線紀錄與流程

這個資料夾放每一批詞上線時留下的證據：候選檔快照、publish plan、apply manifest、上線後檢查。

## 舊的 publisher 凍結為證據

2026-11 以前的每一批都有自己的一組腳本：`scripts/publish-<批>-series.ts`（或 `publish-winter-*`、`publish-travel-tokyo-*`），共 28 支，加上 `prepare-<批>-publish-plan`、`plan-<批>-audio`、`generate-<批>-candidate-audio`、`verify-<批>-audio` 和 `package.json` 裡對應的 npm script。

**這些檔案不再修改。** 它們是當時實際寫進正式資料庫的程式，留著是為了能回答「那一批是怎麼上線的」，以及需要時用同一支腳本做 rollback（manifest 記的是它自己的格式）。修 bug、改流程都只改共用 publisher。

## 新主題的流程（共用 publisher）

適用：開一個新主題的工作批。加詞到已上線主題（`expandsLiveTopic`）、只維護例句的 `post-publication` 批次不走這條路。

1. **登記**：候選檔放 `data/<主題>-series-<yyyy-mm>.json`，在 `lib/catalogue/releases.ts` 尾端加一筆 `guardedCandidate("<主題>-<yyyy-mm>", candidate, { ownsCategoryRecord: true, sharedPublisher: true })`。登記之後一般部署就會守門：詞、圖片、主題都等 publisher。
2. **圖片與審核**：照 `WORD_IMPORT.md` 第 6 節產圖；`output/<主題>-publish-prep/` 下要有 `image-manifest.json`、`visual-review.json`、`semantic-review.json`，span 放 `data/example-spans-<主題>-<yyyy-mm>.json`。
3. **音檔**：
   ```bash
   npm run release:audio:plan -- --release <id>
   npm run release:audio:generate:local -- --release <id>
   npm run release:audio:verify -- --release <id>
   ```
   verify 需要 `ffprobe`、`ffmpeg`，會寫出 `verification-report.json` 和 `mp3-frames-report.json`。
4. **準備 plan**（唯讀）：
   ```bash
   npm run release:prepare-publish -- --release <id> --check-db
   ```
   產出 `output/<主題>-publish-prep/publish-plan.json` 與不可變的 `publish-plan-<sha256>.json`。plan 會鎖住每個審核過的輸入，**也鎖住共用 publisher 自己的程式**（`lib/catalogue/publish/*.ts`、`scripts/publish-release.ts`）：準備之後只要其中任何一個檔案改了，publisher 就拒絕執行，要重新準備。
5. **Dry run**，再用它印出的指紋 apply：
   ```bash
   npm run release:publish -- --release <id>
   npm run release:publish -- --release <id> --apply --confirm-host <db> --confirm-storage <storage>
   ```
   apply 先把 Storage 物件（內容定址、只新增不覆寫）全部上傳並下載比對，最後在**同一個交易**裡寫入草稿並發佈。中途失敗會留下 `apply-manifest-*.json`，用 `--apply --resume <manifest>` 接著做；要撤回用 `--rollback <manifest>`（同樣要兩個指紋），Storage 物件保留。
6. **留證據**：把 plan 與 apply manifest 複製到這個資料夾。

程式在 `lib/catalogue/publish/`：`descriptor.ts`（檔案位置慣例）、`prepare.ts`、`audio.ts`、`plan.ts`（驗證與鎖定）、`database.ts`、`storage.ts`、`publish.ts`。測試：`tests/release-publisher.test.ts`、`tests/release-publisher-postgres.test.ts`（臨時 Postgres 走 dry run、中斷、續跑、重複發佈被擋、rollback）。

## 跨既有分類的圖鑑工作批

規劃時就確認入口支援批次的分類與錄音配置，並把圖鑑詞條及其他產品入口的依賴列清楚。中部 01 發布 23 個詞到 11 個既有分類。旅遊景點依其各自的跨批詞清冊進行驗收。

1. 以一份正式清冊固定每個詞的文字、例句、級別、發音、圖片及媒體雜湊。既有審查只要版本完全吻合即可沿用。準備定稿時集中處理剩餘的編輯、圖片使用與憑證事項。
2. 中部 01 由 `scripts/prepare-chubu01-publication.ts` 產生正式清冊。用共用 `scripts/publish-release.ts` 的 `--release travel-chubu-01 --workspace <Tuji 工作區> --plan <正式清冊>` 做 dry run。資料庫須使用直連或 session mode。發布器會即時查核專用的圖片與音訊桶鎖，並核對既有分類快照。
3. 沿用同一份清冊、儲存目標及資料庫指紋執行 apply。留存 apply manifest；如果上傳中斷，從原清冊續跑。以一般網址及帶查核參數的網址核對兩個學習方向、詞條詳情和公開媒體內容後，再記錄公開時間。

## 日本景點剩餘十一批

十一批由同一入口依批次 ID 載入清冊。圖片與日語音訊沿用正式 `tuji-assets` 中已生效的專用前綴，採內容雜湊及 create-only 上傳。批次的 ID 已登錄在 `data/japan-travel-release-ids.json`。其中九個依賴詞已隨中部 01 景點追加發布，發布器會比對並沿用現有紀錄。各批其餘 233 詞由原批發布。

### 定稿資料

在發布用的程式 checkout 內，存放 `data/japan-travel-releases/<批次 ID>.json`。這份資料由內容定稿時提交，發布器以它為內容來源。調整內容與素材時更新同一份清冊，使用相同發布入口。欄位以 [FinalizedRelease](../../lib/catalogue/publish/japan-publication.ts) 為準。

- `release` 為已登錄的批次 ID。`entries` 收錄該批尚未發布的詞條，排除程式已登錄的九個依賴詞。
- `evidence` 用 `{file, sha256}` 固定已完成的審閱資料。檔案路徑以 Tuji 工作區為根。每個詞條提供三語詞頭與釋義、讀音、兩句及英日可點詞，另附選用 WebP、詞頭日音和兩句日音。圖片和錄音各在定稿資料中標記使用權或聽審結果，並固定檔案雜湊。
- 第一個含「戶外活動」詞的定稿一併提供 `outdoorActivities` 的三語分類文案和已審封面。發布器在同一交易建立分類、翻譯和詞條。已有正式分類時，後續批次直接沿用現有分類及封面。
- 已發布的中部 01 及九個依賴詞保有各自的原版發布清冊。若需要依原始清冊執行復原，使用原發布 checkout 的固定程式版本。

### 執行

先用正式設定檔產生發布計畫，再以同一檔案做 dry run 和 apply。準備發布計畫僅讀取正式資料庫及桶鎖。每次定稿都會得到以 digest 命名的計畫檔。

```sh
node --env-file=<正式設定檔> --import tsx scripts/prepare-japan-release.ts <批次 ID> <Tuji 工作區>
node --env-file=<正式設定檔> --import tsx scripts/publish-release.ts --release <批次 ID> --workspace <Tuji 工作區> --plan <計畫檔>
node --env-file=<正式設定檔> --import tsx scripts/publish-release.ts --release <批次 ID> --workspace <Tuji 工作區> --plan <計畫檔> --apply --confirm-host <DB 指紋> --confirm-storage <R2 指紋>
```

中斷時以原計畫及 `--resume <apply manifest>` 續跑。正式發布後驗收兩個學習方向的詞庫、詞條與公開媒體，並依各景點的詞條依賴驗證開放狀態。下一批從最新分類快照產生計畫。
