# 食安守護者 Food Guardian

## 📋 專案概述

食安守護者 - 校園食安教育遊戲化動態網站，使用 HTML5 + JavaScript + Node.js + Express + Firebase Firestore 建構。

這是一個**完整的動態網站**：瀏覽器只呼叫後端 API，由後端驗證身分與權限後才讀寫 Firestore。

## 🚀 快速開始

### 1. Firebase 設定

請參考 [FIREBASE_SETUP.md](FIREBASE_SETUP.md) 詳細設定步驟：

1. 前往 [Firebase Console](https://console.firebase.google.com/) 建立專案
2. 啟用 Authentication (Email/Password)
3. 建立 Firestore 資料庫
4. 下載 Service Account Key
5. 獲取 Firebase 配置並更新 `firebase-config.js`

### 2. 後端設置

```bash
cd backend
npm install
cp .env.example .env
# 編輯 .env 填入 Firebase 配置
```

### 3. 本地運行

```bash
# 啟動後端服務器
cd backend
npm run dev

# 或使用根目錄的腳本
npm run dev
```

然後在瀏覽器中訪問 `http://localhost:3000`

正式環境的第一位管理員用指令建立（在 `backend` 資料夾執行 `npm run create-admin`），
之後的帳號都在管理員專區新增。詳見 [DEPLOYMENT.md](DEPLOYMENT.md#-建立第一位管理員)。

### 4. 部署

請參考 [DEPLOYMENT.md](DEPLOYMENT.md) 了解部署方式：

- **推薦：** Render（已配置 render.yaml）
- **其他選擇：** 手動伺服器部署、Docker

## 📁 專案結構

```
food-guardian/
├── index.html              # 主頁面
├── style.css               # 樣式表
├── app.js                  # 前端 JavaScript 邏輯
├── firebase-config.js      # Firebase 配置
├── FIREBASE_SETUP.md       # Firebase 設置指南
├── DEPLOYMENT.md           # 部署指南
├── .gitignore              # Git 忽略文件
├── package.json            # 專案配置
├── render.yaml             # Render 部署配置
├── backend/                # 後端服務
│   ├── config/
│   │   └── firebase.js     # Firebase Admin SDK 配置
│   ├── controllers/        # 控制器
│   │   ├── authController.js
│   │   ├── userController.js
│   │   ├── taskController.js
│   │   ├── exchangeController.js
│   │   └── ...
│   ├── middleware/
│   │   └── auth.js         # 認證中介軟體
│   ├── routes/            # API 路由
│   │   ├── auth.js
│   │   ├── user.js
│   │   ├── task.js
│   │   └── ...
│   ├── models/
│   │   └── plate-classifier/  # 餐盤辨識模型（TF.js：model.json、權重分片、metadata.json）
│   ├── server.js          # 主伺服器
│   ├── package.json       # 後端依賴
│   └── .env.example       # 環境變數範本
└── 專案架構書.md           # 原始架構文檔
```

## ✨ 主要功能

### 🔐 使用者認證（自建帳密，不使用 Google／Firebase 登入）
- **學生不能自己註冊**：帳號由 Google 試算表名冊同步建立（學號＝帳號，密碼來自表上的「密碼」欄），
  或由管理員新增。表上的密碼只在新建帳號、或那一格有改時才寫入
- **家長自助註冊**：Email 當帳號，輸入孩子的學號＋密碼才能綁定（一位學生一位家長）
- 老師、技術員、管理員由管理員建立
- 沒有忘記密碼、也不能自己改密碼：學生由試算表或管理員重設，其他人由管理員重設；
  重設後該帳號所有裝置上的登入都會失效
- 密碼至少 8 字，不能和帳號相同、不能是 12345678 這類好猜的
- 重新整理頁面直接回到 App；登入過期或帳號被停用時自動回登入頁
- 右上角顯示登入者、身分、資料更新時間、⟳ 手動更新與登出

### 💰 ESG 幣
- 只有一種幣：**ESG 幣**，只有學生持有（家長、老師沒有幣系統）
- 來源：**學生拍餐盤的結果**（依剩餘量分四級：光盤 0–3%、剩一點 4–20%、剩不少 21–49%、剩一半以上 50% 以上，
  各級額度在管理員面板調整；「剩一半以上」可以設成負數＝扣幣，扣到 0 為止）、家長每日簽到（給幾個也在管理員面板調整，預設 1）
- 拍餐盤一天一次；辨識錯了由管理員更正，幣自動補或收回差額。老師不再逐生勾選「吃完」
- 全班稱重紀錄**不發幣**
- 每一筆增減都和餘額在同一個 transaction 寫進 `coin_transactions` 總帳；管理員面板的「資料檢查」可以核對

### 👥 身分
- 學生、家長、老師、技術員、管理員
- **午餐長不是另一種帳號**：是被指定的學生（`classes.lunchLeaderUserId`），
  學生的功能全部保留，另外多了本班依序稱重紀錄的權限
- **家長**：每日簽到；看得到今日菜單（含孩子的建議攝取與打菜量）與孩子的今日午餐，只能看、不能拍

### 🍱 紀錄與回饋
- **全班剩食紀錄：** 午餐長（或導師）把每道菜的桶子依序放上秤，單純記錄全班剩多少
- **今日午餐（拍餐盤）：** 學生吃完拍一張照片，依剩餘量給回饋與 ESG 幣（模型見下方「餐盤辨識模型」）；
  老師可看本班結果（唯讀）
- **管理員專區：** 分頁（總覽／班級／帳號／設定／同步／資料檢查）。先選班級或搜尋帳號再操作；
  可替任何班稱重（秤連不上時手動輸入）、更正任何學生的餐盤結果、調整 ESG、改家長綁定、指定導師與午餐長
- **問卷系統：** 每日菜色喜好調查（24 小時冷卻，後端驗證）

### 🎁 兌換商城
- 以 ESG 幣兌換環保杯、環保餐具、文具禮包等
- 後端 API 進行庫存和餘額檢查
- 兌換與抽到的獎品先是「待領取」，管理員專區「獎勵」分頁列出待處理，交給學生後標記「已發放」；
  兌換的商品可以「取消並退幣」（退幣、補庫存同一筆交易，退幣不算進英雄榜）。學生在商城下方看得到「我的獎品」
- 兌換商城與抽獎是兩個獨立開關（管理員專區「設定」；環境變數 `SHOP_ENABLED`、`LOTTERY_ENABLED` 是營運層硬開關）

### 🎰 抽獎系統
- 每次消耗 40 ESG 幣
- 獎池由管理員在「設定」管理（`lottery_prizes`）：每個獎品有等級（大獎／稀有獎／小獎）、權重、庫存、啟用；
  中獎機率＝權重 ÷ 抽得到的獎品權重總和。獎池空了抽獎自動暫停，不會扣幣
- 讀獎池、抽、扣庫存、扣幣、抽獎紀錄在同一個 transaction（最後一件只會被一個人抽到），用密碼學亂數
- 大獎公告全站看得到，得獎者姓名中間遮掉（王○明），得獎的本人看全名；橫幅在頂端列下方、可以關掉

### 🔔 系統公告與問題回報
- 右上角 🔔，有未讀亮綠點；打開看公告，最下面可以回報系統問題、看自己回報的處理進度
- 管理員專區「公告」分頁發布：全系統、某年級、某班、某個人；收件對象可選學生與老師、含家長、或只發家長
- 自動個人通知：獎品標記「已發放」時通知學生、問題回報的處理階段更新時通知回報的人（通知發不出去不影響發放或更新）
- 程式裡要發個人通知，呼叫 `backend/lib/notices.js` 的 `notifyUser({ userId, title, body, source })`；
  自動通知不會出現在管理員的「發布紀錄」
- 管理員專區「回報」分頁：標記處理階段（新回報／處理中／已解決／不處理），已結案的從「全部」調出來
- 公告用到一個複合索引（notices：audienceKeys＋createdAt），上線前要 `firebase deploy --only firestore:indexes`

### 🏆 排行
- **個人英雄榜：** 這段期間（本週／本月／本學期）獲得的 ESG 幣，花掉不會掉名次；別人的姓名中間遮掉
- **首頁 ESG 幣列：** 班排、校排（名次／全班或全校在籍學生數）與本週家長簽到給的幣
- 個人英雄榜顯示前幾名在管理員面板調整（預設 20）
- **班際排行榜：** 全班同學這段期間獲得的 ESG 幣加總，範圍全校，同分同名次

### 📊 剩食分析
- 各班各菜的剩餘量曲線、跨班支援（哪班還有剩）
- **今日各菜品剩餘量（跨班支援）：** 只看一個「空桶門檻」（公克，管理員「設定」可調，預設 300 g）——
  本班這一桶低於門檻，才列出同一道菜高於門檻的別班（去那裡拿）；本班還高於門檻就不顯示別班
- **剩餘量變化／減碳量／光盤率：** 同年級各班的長條圖（近 7 天或近 30 天每天的平均），最後一根是年級平均；
  點一根長條看那一班每天的折線（疊上年級平均的虛線）。管理員可以切換年級
  - 剩餘量是人均剩食克數，只算已按「完成紀錄」的日子
  - 減碳量＝人均剩食克數 × 2.5（g CO₂e，係數在 `backend/config/schema.js` 的 `STATS`）
  - 光盤率＝光盤（剩 0–3%）人數 ÷ 全班在籍學生數
- **今日剩餘量：** 選到的班今日人均剩食克數，跟上一次（通常是昨天）比的增減百分比；變少綠框、變多紅框
- **昨日光盤率：** 學生「今日午餐」拍照鍵右邊，上一個有人拍餐盤的日子全校各班的光盤率與全校平均
- **建議打菜量：** 今日菜單每道菜旁邊標「建議幾匙」（程式在 `backend/lib/serving.js`）
  - 一般份量＝這道菜的每人份量 ÷ 一匙幾公克（管理員面板「設定」可調，預設 150 g），算到 1/8 匙
  - 依體位增減：差額直接取自建議攝取熱量（正常 774、過重 −50、過輕 +50 大卡，這組沒有改），
    所以熱量和匙數講的是同一件事
    - 過重：只減主食，蔬菜、主菜照一般份量（國健署兒童肥胖防治：多吃低熱量高營養密度的蔬菜與瘦肉，
      「飯跟蔬菜一樣多、豆魚蛋肉一掌心」）
    - 過輕：主食 6 成、主菜 4 成（比照教育部午餐營養基準由國小高年級到國中加熱量時，
      全穀雜糧 +0.75 份、豆魚蛋肉 +0.5 份的配法）
    - 熱量換公克用食物代換表：米飯 1.75 大卡／克（1 份 70 大卡＝40 公克）、主菜約 2.0 大卡／克（估計值）
  - ±50 大卡約等於 1/8 匙的飯（約 33 大卡）；比 1/8 匙更細的差異打菜時做不到，就照一般份量
  - 體位依衛福部「兒童及青少年生長身體質量指數建議值」（102.06.11）依年齡、性別判定；滿 18 歲用成人標準

## 🔧 技術棧

### 前端
- **HTML5 / CSS3 / JavaScript**（`index.html`、`app.js`、`admin.js`，沒有建置步驟）
- 不使用 Firebase SDK：瀏覽器只跟後端說話，登入後拿到後端簽的 JWT

### 後端
- **Node.js + Express** - API 服務器
- **firebase-admin** - 用服務帳戶讀寫 Firestore（不受安全規則限制，權限全在後端判斷）
- **Helmet、CORS、速率限制**
- **TensorFlow.js（WASM 後端）＋ sharp** - 餐盤辨識（見下方）

### 餐盤辨識模型
- 模型檔：`backend/models/plate-classifier/`（Keras 轉出的 TF.js layers-model，MobileNetV2 底，四類：
  `0-3%`、`4-20%`、`21-50%`、`51-100%`）；程式在 `backend/lib/plateModel.js`
- 在後端跑：學生改不了結果，發 ESG 幣才可信。照片只用來辨識，不會存下來
- 流程：sharp 解 JPEG／PNG／WebP、依 EXIF 轉正、拉伸成 224×224 → 像素 ÷ 127.5 − 1 → 模型 → 四類機率
- **級距看機率最高的那一類**（決定回饋與幣）；畫面上的「剩約幾 %」是各類中點的機率加權平均，
  再夾回該級距的範圍內，所以數字和級距不會互相矛盾
- 每筆結果記著模型版本（`模型名@檔案雜湊`）與信心度，管理員更正時會保留模型原本的判定，之後校正模型用得到
- 伺服器啟動時先載入並暖機；載入失敗時學生拍照會暫停（回 503），原因寫在伺服器日誌
- **換模型**：把新的轉檔結果（`model.json`、`group1-shard*.bin`、`metadata.json`）整包換進同一個資料夾再重啟。
  `metadata.json` 的 `classes` 必須是「下限-上限%」，而且每一類的中點要落在不同的餐盤級距，否則拒絕載入
- 自動測試可設 `PLATE_MODEL_STUB=true` 改用假結果（只在連模擬器時有效）

### 資料庫
- **Firebase Firestore**（帳號密碼自己管：bcrypt 雜湊存在 `users`，不使用 Firebase Authentication）

## 📊 Firestore 資料表

集合名稱的唯一來源是 `backend/config/schema.js` 的 `COL`。主要的：

- `users` - 帳號、角色、班級、`esgCoin`（唯一的幣別）
- `account_index` - 帳號 → userId（登入只查這張表，也是帳號不重複的鎖）
- `classes` - 班級、導師、午餐長（`lunchLeaderUserId`）
- `plate_scans` - 學生每天一筆的餐盤結果（含這筆發了多少幣）
- `meal_sessions`、`dish_leftovers` - 全班稱重紀錄
- `coin_transactions` - ESG 幣總帳（只增不改）
- `daily_menu`、`dishes`、`devices`、`device_readings`、`parent_sign_ins`、`task_records`、
  `reward_items`、`exchange_records`、`lottery_records`、`lottery_announcements`、`system_config`

## 🔌 API 端點

依功能分在 `backend/routes/`（auth、user、plate、record、parent、exchange、lottery、menu、
leaderboard、support、stats、task、admin、tech、device）。秤的端點見 `DEVICE_API.md`。

常用的幾個：
- `POST /api/auth/login` - 登入，回傳 JWT（只含 uid 與 tokenVersion；角色每個請求都從 `users` 重讀）
- `POST /api/auth/register`、`POST /api/auth/verify-student` - 家長註冊、先確認孩子帳密（學生不開放註冊）
- `GET /api/user/profile` - 自己的資料（唯讀；前端每 60 秒自動更新時會呼叫）
- `GET /api/plate/today`、`POST /api/plate/scan` - 今日午餐：看結果、拍餐盤
- `GET /api/record/weigh-queue`、`POST /api/record/weigh` - 全班稱重
- `GET /api/leaderboard`、`GET /api/leaderboard/classes` - 個人英雄榜（含全校在籍人數）、班際排行
- `GET /api/leaderboard/me` - 首頁的班排、校排與本週家長簽到給的幣
- `GET /api/stats/grade` - 同年級各班的人均剩食、減碳量、光盤率（首頁三張長條圖）
- `GET /api/stats/clean-yesterday` - 上一個有人拍餐盤的日子，全校各班光盤率與全校平均
- `GET /api/stats/leftover-trend`、`GET /api/stats/clean-rate` - 單一班級（或全校）的每日曲線（舊版畫面用，仍保留）
- `/api/admin/*` - 管理員專區（班級、帳號、餐盤更正、ESG 調整、資料檢查）

## 🛡️ 安全性

- 帳號密碼登入（bcrypt），後端簽 JWT（固定 HS256）；停用或改角色在下一個請求就生效，
  重設密碼時 `tokenVersion` +1，舊的登入全部失效
- `JWT_SECRET` 沒設、太短或還是範例字串時拒絕啟動（只有連模擬器時放行）
- 帳號不存在與密碼錯誤回同一句話、花一樣的時間；停用的帳號要密碼對了才告知
- 速率限制：登入後依使用者、未登入依 IP；帳密錯誤另外依「帳號＋IP」與「帳號」計次，
  登入、家長註冊、驗證孩子帳密共用額度
- 所有資料操作都經後端，瀏覽器沒有資料庫憑證；密碼雜湊不會出現在任何 API 回應
- Helmet 安全標頭（CSP 只允許自己的網域）、CORS 限制來源；只有拍餐盤接受大的 JSON（8MB），其餘 100KB
- 登出時 `tokenVersion` +1：這個帳號已發出的登入全部失效（被複製走的 token 也一樣）
- 500 錯誤只回通用訊息，不帶內部錯誤；JSON 格式錯誤也只說「請求格式錯誤」
- 安全事件寫成 `[security]` 開頭的 JSON 日誌：帳密錯誤、帳號被鎖、被限速、用到已撤銷的 token（不記密碼與 token）
- 秤回報的文字欄位會清洗、裝置編號只收英數

### 刪除帳號與班級（連同相關資料）
- 有歷史紀錄的帳號、班級也能刪，但會**連同所有相關資料一起刪**，救不回來（`backend/lib/deletion.js`）：
  - 帳號：幣的總帳、餐盤、任務／問卷、兌換、抽獎、家長簽到、問題回報、個人通知；餘額作廢；
    學生的家長帳號一起刪；還沒領的獎品取消、庫存補回；導師／午餐長身分、大獎公告一併清掉
  - 班級：班上學生（含家長）照上面整個刪；老師等其他帳號保留、班級清空；稱重場次、各菜剩餘量、
    秤的讀數、發給這班的公告刪掉；綁在這班的秤解除綁定（裝置保留）
- 按刪除會先跳出警告，列出會刪掉哪些、各幾筆；要**再輸入自己的密碼**才會真的刪
  （密碼錯回 403、不會被登出；同一個人錯 5 次鎖 15 分鐘，`REAUTH_FAIL_MAX`）
- 他發布的公告、他經手處理的別人的紀錄不會動（那是別人的資料）；刪除會留 `[security]` 紀錄（不含密碼）
- 只是不想讓人登入，請用「停用帳號」，資料會留著
- 公告、問題回報也能在管理員專區刪除（刪公告：所有收件人那邊同時消失）；
  兌換與抽獎的紀錄不能單筆刪（那是幣的交易憑證，跟總帳對得上才查得了帳），待領取的兌換可以「取消並退幣」

### 防 XSS：前端寫 HTML 只有一條路
- 寫進頁面的 HTML 一律 `setHtml(el, html\`<p>${值}</p>\`)`（定義在 `app.js` 最上面）：
  樣板裡寫死的部分是 HTML，插進去的值**自動**跳脫（`& < > " '`，屬性裡也安全），不用再記得包什麼函式
- 要嵌另一段 HTML 就插另一個 `html\`\`` 的結果；一串東西用 `html.join(list, 分隔)` 接（取代 `.map().join('')`）；
  清空元素用 `el.textContent = ''`；只是要放文字就直接用 `textContent`
- CSP 開了 Trusted Types（`require-trusted-types-for 'script'`）：Chrome、Edge 會直接拒絕 `el.innerHTML = 字串`，
  只收 `setHtml` 裡那個 policy 產生的值——有人又直接寫 innerHTML，開發時就會報錯，不會默默變成漏洞
- 伺服器存的是使用者原本打的字（不在輸入端把 `<` 改掉），跳脫只在輸出到畫面時做一次，才不會出現 `&amp;lt;` 這種跳脫兩次的字

### ESG 幣當成真的金流
- 每一筆增減都在 transaction 裡「先讀餘額再寫」，餘額與總帳一起寫；增減量與餘額必須是整數，
  NaN、小數、缺漏一律拒絕（不會被當成 0 變成免費）
- 兌換：商品必須是兌換類、價格是正整數；庫存與扣幣同一筆交易，搶最後一件只會成交一筆
- 兌換與抽獎帶請求編號（冪等）：網路重送、同時送出都只扣一次；前端按下去到回來之前不能再按
- 抽獎用密碼學亂數（`crypto.randomInt`）；商城關閉時兌換與抽獎一起停
- 管理員調整：整數、單次上限 10000、一定要寫原因（記在總帳上）；學生還有幣時不能改成沒有幣的身分
- 家長簽到、看孩子資料：家長與孩子兩邊的綁定都對得上才算，失效的綁定不能領幣
- 稱重紀錄：午餐長與導師只能記今天，補登過去只限管理員，誰都不能記未來
- 假辨識結果（開發用）只在連模擬器時能用，連正式資料庫一律關閉

### 時間一律以台灣時間為準
- 所有日期欄位（`date`：哪一天的餐盤、簽到、稱重、抽獎次數…）都是台灣的日曆日，由 `backend/lib/dates.js` 明確以 `Asia/Taipei` 計算，
  不看主機時區——Render、Docker 的主機是 UTC，以前台灣 00:00–08:00 會被算成前一天
- `server.js` 一啟動就把程序的時區設成 `Asia/Taipei`，日誌、安全事件紀錄的時間都是台灣時間（`+08:00`）
- API 回傳的時間點（`…Z` 的 ISO 字串）是絕對時間，瀏覽器會自己換成當地時間顯示；裝置校時用的 `serverTime` 也維持 UTC

### 保持喚醒
- 伺服器每 10 分鐘請求自己對外網址的 `/health` 一次，免費主機不會閒置休眠
  （Render 上自動啟用；其他主機設 `SELF_PING_URL`，`SELF_PING=off` 關掉，見 `backend/.env.example`）

## 🧪 測試

### 本地測試
1. 完成 Firebase 設置
2. 設置後端環境變數
3. 啟動後端服務器
4. 訪問 `http://localhost:3000`
5. 測試登入、家長註冊、拍餐盤等功能

### 功能測試清單
- [ ] 名冊同步建立學生帳號，學生用學號＋表上的密碼登入
- [ ] 家長用孩子的學號＋密碼註冊綁定
- [ ] 使用者登入/登出（登出後畫面只剩登入區）
- [ ] 學生拍餐盤、看到回饋與 ESG 幣
- [ ] 午餐長完成全班稱重紀錄
- [ ] 提交問卷
- [ ] 兌換物品
- [ ] 進行抽獎
- [ ] 查看剩食分析

## 🚀 部署指南

詳細部署步驟請參考 [DEPLOYMENT.md](DEPLOYMENT.md)：

### 推薦方式：Render
1. 推送到 GitHub
2. 在 Render 創建 Web Service
3. 設置環境變數
4. 自動部署

### 其他方式
- 手動伺服器部署
- Docker 容器化部署

## 🐛 故障排除

### 後端啟動失敗
- 檢查 Node.js 版本（需要 v14+）
- 確認已安裝依賴 (`npm install`)
- 檢查環境變數設置
- 查看錯誤日志

### API 連接失敗
- 確認後端服務器正在運行
- 檢查 `firebase-config.js` 中的 API_BASE_URL
- 檢查 CORS 設置
- 查看瀏覽器控制台錯誤

### 後端連不上 Firestore
- 檢查 Service Account Key 與專案 ID
- 本機開發可用模擬器（設 `FIRESTORE_EMULATOR_HOST`）
- 查看後端日志

### 部署問題
- 參考 [DEPLOYMENT.md](DEPLOYMENT.md) 故障排除部分
- 檢查部署平台日志
- 確認環境變數設置

## 📞 支援

如有問題，請：
1. 查看 [FIREBASE_SETUP.md](FIREBASE_SETUP.md)
2. 查看 [DEPLOYMENT.md](DEPLOYMENT.md)
3. 檢查瀏覽器控制台錯誤信息
4. 檢查後端服務器日志
5. 聯繫開發團隊

## 📄 授權

此專案為教育用途。

## 🙏 致謝

感謝所有為此專案貢獻的人。
