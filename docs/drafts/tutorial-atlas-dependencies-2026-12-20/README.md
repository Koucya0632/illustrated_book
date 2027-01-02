# Tutorial 主圖鑑依賴：候選研究（2026-12-20）

狀態：**製作中、未獨立審查、不可發布**。需求來源為澳洲大學 tutorial 隔離場面 `au-tutorial-action-schema4.json`，SHA-256 `8ea87f98dd950a44001d2a407c0132a8146ec451a7ce69e34c6fe02b602efc53`；該場 01、02、04、05、06 無 `wordIds`。這是主圖鑑另批研究，不寫場面或正式詞庫。概念及 ID 僅提案，不保證未佔用或正式穩定，待完整跨來源查重及獨立審核。

地點是虛構雪梨大學、學習語言澳洲英語，介面繁中／日文；不得把某大學的延期規則外推。五個概念可分辨成分組合作、單張投影片、截止日／時間、期限延長和點名；不把申請延期視作已批准。可圖像化是製作提案，不是已審圖片：依序可用學生小組、單張抽象投影片、期限行事曆、延期申請介面示意、教師點名；不得以日期或標示洩漏場面正答。例句圖片應各自審查，涉及日文、英文、地區或詞典的細節待覆核。

## 來源與查重邊界

2026-12-20 11:02 UTC 唯讀公開 `https://tuji.nexflow.team/api/words?lang=zh-Hant&learning=zh-en`，HTTP 200，`total=1469`、`words=1469`，原回應 SHA-256 `ced1b18942c9ae89afb2059438357cc5e948a516ca1e0b31d4c847614790adcd`，與內容工作樹 `scenes/drafts/restaurant-waitlist-atlas-candidates-2026-12-18/public-api-zh-en-2026-12-18.json` 一致。查英文詞頭／ID 子字串 group、team、collabor、slide、lecture、presentation、deadline、due、extension、extend、portal、attendance、present、roll、here、sign in、check in；繁中查 組隊、合作、投影片、幻燈、截止、期限、延期、點名、出席、在場、報到。該方法不保證發現所有同義詞；API 不提供主詞的完整日文釋義或例句。日文方向已按後述公開快照作有限詞頭查重；資料庫、日文近義詞、未發布保留 ID 和其他工作批未全部查完，各查重結論暫限其對應公開快照。

僅在本 repo `data/**/*.json` 遞迴檢查 `id`／`wordId`／`word_id`，五個提案 ID 未見精確命中；不是對 TypeScript、其他 repo 或遠端草稿的全域保留檢查。`data/example-spans-convenience-store-2026-09.json` 有 `due date` 作其他例句語境 gloss，不是已公開主詞證據；不得忽略相關概念審查。`student-portal` 為已公開學生入口，可與 05 的入口對應但不等於延期申請；`extension-cord`、`wifi-extender`、`clock`、`calendar`、`check-in-counter` 分別是延長線、訊號延伸器、時鐘、日曆、報到櫃檯，不可替代五個目標。

概念參考（查閱 2026-12-20）：[Oxford group work](https://www.oxfordlearnersdictionaries.com/definition/english/group-work)；[Cambridge due date](https://dictionary.cambridge.org/dictionary/english/due-date)（亦有預產期義，本批限定作業期限）；[Cambridge roll call](https://dictionary.cambridge.org/dictionary/english/roll-call)；[Cambridge extension](https://dictionary.cambridge.org/dictionary/english/extension)；[墨爾本大學延期](https://students.unimelb.edu.au/course-admin/assessment-adjustments/extensions) 僅支持其院校頁之術語，不作通則。投影片的[Oxford 電子簡報單頁義](https://www.oxfordlearnersdictionaries.com/definition/english/slide_2)已核，整個 presentation slide 片語 IPA 與澳洲在地用語仍待核。

## 待審詞稿（每詞兩句；日文讀音／讀音分段為候選）

### group-work — group work／グループワーク（ぐるーぷわーく）／小組合作

- 範圍：一組人共同完成活動；和一個組別、組員數量不是同一概念。01 三問法是組成三人一組，與合作活動有關但不完全同義，不能僅憑此卡自稱精確覆蓋該題。詞頭讀音分段：`グループワーク → ぐるーぷわーく`。IPA 英 UK `/ˈɡruːp wɜːk/`、US `/ˈɡruːp wɜːrk/` 依 Oxford；澳音待核。
- 定義：學生等人一起分工或合作完成活動。／学生などがグループで協力して活動に取り組むこと。
- A2：We do group work in class.／授業でグループワークをします。／我們在課堂上進行小組活動。
- B1：During group work, we share our ideas before choosing one.／グループワークでは、一つ選ぶ前に意見を出し合います。／小組活動時，我們先交換意見，再選擇其中一個想法。

### presentation-slide — presentation slide／スライド（すらいど）／簡報投影片

- 範圍：簡報中單張投影片，可用於課堂或一般簡報；不另造 lecture slide，該詞是場景限定而非不同物件。不等同紙本書頁或整場講座。`スライド → すらいど`；片語 IPA 待詞典核實，勿合成猜測。
- 定義：簡報中顯示文字或圖像的一頁畫面。／発表で文字や画像を示す一枚の画面。
- A2：Please look at this slide.／このスライドを見てください。／請看這張投影片。
- B1：I edited the slide because the chart was hard to read.／グラフが見にくかったので、スライドを編集しました。／因為圖表不容易看清楚，我編輯了投影片。

### due-date — due date／提出期限（ていしゅつきげん）／繳交期限

- 範圍：任務應完成或繳交的日期，含上下文另指定的時間；不含預產期義。因日文詞頭限定提交，跨一般繳費等廣義用途前需另審。`提出 → ていしゅつ`／`期限 → きげん`。Cambridge US `/ˈduː ˌdeɪt/`、UK `/ˈdʒuː ˌdeɪt/`；澳音待核。
- 定義：必須繳交作業或文件的期限。／課題や書類を提出しなければならない期限。
- A2：The due date is Friday.／提出期限は金曜日です。／繳交期限是星期五。
- B1：I checked the due date before I planned my week.／一週間の予定を立てる前に、提出期限を確認しました。／我在安排這一週的計畫前確認了繳交期限。

### assignment-extension — assignment extension／課題の提出期限の延長（かだいのていしゅつきげんのえんちょう）／作業繳交延期

- 範圍：作業繳交期限的延長；`request an extension` 是提出請求，批准與否是另一事件，不能混為一談。更一般 extension 多義，故保留作業限定；和 due-date 是不同概念。日文讀音分段：`課題→かだい`、`の`、`提出→ていしゅつ`、`期限→きげん`、`の`、`延長→えんちょう`。完整片語 IPA 待查。
- 定義：讓作業的原繳交期限延後；申請不保證獲准。／課題の提出期限を延ばすこと。申請しても認められるとは限りません。
- A2：I asked my teacher for more time on my assignment.／先生に課題の期限を延ばしてほしいと頼みました。／我請老師給我更多時間完成作業。
- B1：My tutor agreed to extend my assignment deadline because I was ill.／体調が悪かったので、チューターは私の課題の提出期限を延ばすことに同意しました。／因為我身體不適，導師同意延長我的作業繳交期限。

### roll-call — roll call／点呼（てんこ）／點名

- 範圍：逐一呼名確認人是否在場，非名單本身或簽到完成；06 問句是在點名語境確認人在場，非三問法都逐字說 roll call，僅答後條件候選。`点呼→てんこ`。Cambridge UK `/ˈrəʊl ˌkɔːl/`、US `/ˈroʊl ˌkɑːl/`；澳音待核。
- 定義：依名單逐一叫名，以確認誰在場。／名簿の名前を順に呼び、誰がいるか確認すること。
- A2：The teacher takes roll call.／先生が点呼を取ります。／老師進行點名。
- B1：I answered when the teacher called my name during roll call.／点呼で先生に名前を呼ばれたとき、返事をしました。／點名時，老師叫到我的名字，我回答了。

## 未完成與交接

十句英文／日文的 20 組可點詞塊、三語語境 gloss 與日文 kana 已備於 `sentence-spans-candidate.json`；重組及結構檢查見 `verify-spans.py`，語義、斷詞及讀音尚待獨立審查，不能視為已通過圖鑑雙例句契約。五詞的 CEFR、用語、三語語義、日文自然度、詞性／讀音及英文讀音仍待逐項審查；兩句是否達 A1–A2／B1–B2、圖像是否準確呈現抽象概念亦待審。圖片、主詞與例句音訊、權利、真機與無障礙均未製作或驗證，無正式資產。主詞 ID、日文方向完整同義查重、其他工作批候選及資料庫狀態未驗。不得將此稿寫入正式 wordIds、公開目錄、種子或 fallback，也不得稱已上線。製作 agent 與獨立審查 agent 不同；此版本待獨審，不代表審查通過。

## 日文方向補充查核

2026-12-20 唯讀公開 `https://tuji.nexflow.team/api/words?lang=zh-Hant&learning=zh-ja`：HTTP 200、`total=1450`、`words=1450`，回應 SHA-256 `aac41c8976b798ee22bd9cce8e4d98910fff780844cc0c7f1f4662d912e636ed`。精確子字串查日文詞頭／ID／繁中 `グループワーク`、`スライド`、`提出期限`、`期限`、`延長`、`点呼`、`出席確認`、`小組`、`投影片`、`延期`、`點名`；相近命中 `extension-cord／延長コード／延長線`，非期限延長。未窮盡詞形變化及近義語，日文方向完整去重仍待完成。既有 `scenes/drafts/jp-five-atlas-handoff-2026-12-17.md` 把日本大學點名標為概念缺口，不是已發佈詞條。

## 詞塊、同義語與難度自檢（2026-12-20）

`sentence-spans-candidate.json` 是以此文 10 句為唯一來源的 20 句英日詞塊候選，每句 2–8 個可點詞塊；英文無假名，日文每個可點詞塊含完整假名，語境義各有繁中／日文／英文。從 repo 根目錄執行 `/usr/bin/python3 docs/drafts/tutorial-atlas-dependencies-2026-12-20/verify-spans.py` 可重組逐字核對原句、檢查可點數及資料結構；不能以機械檢查取代語義、讀音、UI 或獨立審核。助詞、冠詞、連接詞、空白、標點獨立且不可點。候選中所有詞塊尚待獨審，不冒稱已通過。

五組第一句分別為單一主要命題；第二句分別加入「先後」「原因」「先後」「原因」「時間」關係，作 A2/B1 **初估**，具體日文難度、自然語序與「takes roll call」慣用程度尚待審。`assignment-extension` 第一例為向老師請求多一點作業時間；第二例為因身體不適，導師同意延長該例的作業期限，並非保證申請必獲准。自然度、程度區分與日英繁對齊仍需獨立審查，不能以難度標籤自動通過。

日文方向追加 NFKC 子字串搜尋 `グループ、班、共同、協力、討論、スライド、プレゼン、投影、画面、締切、締め切、期限、期日、納期、延長、延期、猶予、点呼、出欠、出席、在席、呼名`，唯一相近有投影機／幕、畫面保護貼、延長線、班級日誌等背景或不同物件，無精確匹配；與 `public-zh-ja.json` 的 1450 筆固定回應相對照，不代表所有語義近義詞均已排除。`public-zh-en.json`、`public-zh-ja.json` 為各方向公開回應的固定副本；不含登入、自訂或私有清單。日本國語辭典對 [グループワーク](https://kotobank.jp/word/%E3%81%90%E3%82%8B%E3%83%BC%E3%81%B7%E3%82%8F%E3%83%BC%E3%81%8F-3150836) 亦列社會工作專業義，應保留課堂語境；[鳥取大學](https://www.tottori-u.ac.jp/secure/1633/reasonable_accommodation.pdf) 使用「課題の提出期限の延長」，不代表澳洲學校程序相同。完整片語 presentation slide 和 assignment extension 的 IPA 目前未有詞典直接證據，保持待核，切勿把單詞 IPA 拼成已核片語。
