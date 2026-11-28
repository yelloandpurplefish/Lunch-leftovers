# Firebase 設置說明

這個專案只用 Firebase 的 **Firestore**，而且只從後端（firebase-admin、服務帳戶）存取。

- **不使用 Firebase Authentication，也不使用 Google 登入**：帳號密碼由後端自己管
  （bcrypt 雜湊存在 `users`，登入後後端簽 JWT，見 `backend/lib/authToken.js`、`backend/lib/credentials.js`）。
- **瀏覽器不載入 Firebase SDK**，也沒有任何 Firebase 前端設定；前端只呼叫自己的 `/api`。
- Firestore 安全規則是**全部拒絕**（`firestore.rules`）。服務帳戶不受規則限制，所以後端照常讀寫，
  瀏覽器則完全碰不到資料庫。

## 1. 建立 Firebase 專案

1. 前往 [Firebase Console](https://console.firebase.google.com/)
2. 點擊「新增專案」，按照步驟完成

## 2. 建立 Firestore 資料庫

1. 在 Firebase Console 中選擇「Firestore Database」→「建立資料庫」
2. 選「正式版模式」（規則全部拒絕，之後會用專案裡的 `firestore.rules` 覆蓋）
3. 選擇離使用者最近的位置

不需要到「Authentication」啟用任何登入方式。

## 3. 取得服務帳戶金鑰（給後端用）

1. 專案設定 → 服務帳戶 → 產生新的私密金鑰
2. 本機：存成 `backend/service-account-key.json`（已在 `.gitignore`）
3. 雲端（Render 等）：把 JSON 壓成單行，設成環境變數 `FIREBASE_SERVICE_ACCOUNT_KEY`

**不要把金鑰提交到 Git。** 有這把金鑰就能讀寫整個資料庫。

## 4. 部署規則與索引

```bash
npx firebase deploy --only firestore:rules,firestore:indexes --project <你的專案 ID>
```

- `firestore.rules`：全部拒絕
- `firestore.indexes.json`：後端查詢需要的複合索引（缺索引時後端啟動會印出建立連結）

## 5. 設定後端並啟動

```bash
cd backend
cp .env.example .env      # 至少填 JWT_SECRET（32 字元以上的亂碼）
npm install
npm start
```

`JWT_SECRET` 沒設、太短或照抄範例字串時，後端會拒絕啟動（只有連模擬器時放行）。

## 6. 建立帳號

- 學生：管理員面板「同步」→ 從 Google 試算表名冊建立（學號＝帳號，密碼來自表上的密碼欄），
  或在「帳號」分頁手動新增
- 家長：登入頁的「家長註冊」，要輸入孩子的學號＋密碼
- 老師、技術員、管理員：管理員在面板新增
- 開發用測試帳號：見 `TESTING.md`（`SEED_TEST_ACCOUNTS`、`TEST_USER_PASSWORD`）

## 本機開發：不連正式專案

用 Firestore 模擬器就不需要任何金鑰，資料存在記憶體、重啟即清空：

```bash
npx firebase emulators:start --only firestore --project lunch-leftovers-dev
# 另一個視窗，backend/.env 設 FIRESTORE_EMULATOR_HOST=127.0.0.1:8080
cd backend && npm start
```

## 故障排除

### 後端連不上 Firestore
- 確認 `service-account-key.json` 或 `FIREBASE_SERVICE_ACCOUNT_KEY` 正確
- 用模擬器時確認模擬器已經先啟動

### 後端拒絕啟動：JWT_SECRET
- 在 `.env` 設一串至少 32 字元的亂碼：
  `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`

### 登入一直說帳號或密碼錯誤
- 學生的帳號是學號；名冊同步前建的學生可能沒有密碼，管理員面板「資料檢查」會列出
  「在用中的帳號沒有密碼」
- 同一帳號錯太多次會暫停 15 分鐘
