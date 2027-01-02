# 食安守護者後端 API

## 📋 專案概述

食安守護者的後端 API，使用 Node.js + Express + Firebase Firestore 建構。

## 🚀 快速開始

### 1. 安裝依賴

```bash
cd backend
npm install
```

### 2. Firebase 設定

1. 前往 [Firebase Console](https://console.firebase.google.com/)
2. 建立新專案或選擇現有專案
3. 啟用 Firestore Database
4. 啟用 Authentication
5. 下載 Service Account Key：
   - 點擊專案設定 → 服務帳戶
   - 點擊「產生新的私密金鑰」
   - 下載 JSON 檔案並重新命名為 `service-account-key.json`
   - 將檔案放在 `backend/` 目錄下
6. **重要：** 不要將 `service-account-key.json` 提交到 Git

### 3. 環境變數設定

複製 `.env.example` 為 `.env`：

```bash
cp .env.example .env
```

編輯 `.env` 檔案，填入你的 Firebase 設定：

```env
FIREBASE_PROJECT_ID=your-project-id
FIREBASE_CLIENT_EMAIL=your-client-email
FIREBASE_PRIVATE_KEY=your-private-key
FIREBASE_DATABASE_URL=https://your-project-id.firebaseio.com

# 必填，至少 32 字元的亂碼；沒設、太短或照抄範例都會拒絕啟動（只有連模擬器時放行）
# 產生：node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
JWT_SECRET=

PORT=3000
NODE_ENV=development
```

### 4. 啟動伺服器

開發模式（自動重啟）：
```bash
npm run dev
```

生產模式：
```bash
npm start
```

伺服器將在 `http://localhost:3000` 啟動

## 📁 專案結構

```
backend/
├── config/
│   └── firebase.js          # Firebase 設定
├── controllers/
│   ├── authController.js    # 認證控制器
│   ├── userController.js    # 使用者控制器
│   ├── taskController.js    # 任務控制器
│   ├── lotteryController.js # 抽獎控制器
│   ├── exchangeController.js # 兌換控制器
│   ├── leaderboardController.js # 排行榜控制器
│   └── analysisController.js # 分析控制器
├── middleware/
│   └── auth.js              # 認證中介軟體
├── routes/
│   ├── auth.js              # 認證路由
│   ├── user.js              # 使用者路由
│   ├── task.js              # 任務路由
│   ├── lottery.js           # 抽獎路由
│   ├── exchange.js          # 兌換路由
│   ├── leaderboard.js       # 排行榜路由
│   └── analysis.js          # 分析路由
├── .env                     # 環境變數（不提交到 Git）
├── .env.example             # 環境變數範本
├── package.json             # 專案依賴
├── server.js                # 主伺服器檔案
└── service-account-key.json # Firebase Service Key（不提交到 Git）
```

## 🔌 API 端點

路由依功能分在 `routes/`，完整清單見上層的 `README.md`；稱重模組的端點見 `DEVICE_API.md`。

### 認證相關（自建帳密，不使用 Google／Firebase 登入）

- `POST /api/auth/login` - 登入（學生用學號、家長用 Email、其他角色用管理員給的帳號）
- `POST /api/auth/register` - **家長**註冊：要附孩子的學號＋密碼（學生不開放註冊）
- `POST /api/auth/verify-student` - 家長註冊前先確認孩子的學號＋密碼（回遮罩過的姓名）
- `POST /api/auth/logout` - 登出（只清前端；要讓所有裝置失效請由管理員重設密碼）
- `POST /api/auth/change-password` - 第一次登入（或被重設後）把學校發的密碼換成自己的：body `{ newPassword }`，
  回新的 token（舊的登入在所有裝置上失效）。只給待更換的帳號用，其他時候回 403

學生帳號只由試算表名冊同步（`POST /api/admin/sync/students`）或管理員建立。
學校發的密碼（試算表、管理員新增或重設）都標成 `mustChangePassword`：學生的預設是班級＋座號（跟帳號一樣），
登入後只能打 `GET /api/user/profile`、`change-password`、`logout`，其他 API 回 403（`code: MUST_CHANGE_PASSWORD`），
換好才放行。孩子還在用學校給的密碼時，家長註冊與 verify-student 回 409。
沒有忘記密碼：忘記了由管理員重設，重設後下次登入要再換一次。
**【暫停中】**（2026-12-27 起）上面的 403 與 409 都註解掉了：學校給的密碼也能用全部 API、也能拿來綁家長。
`mustChangePassword` 照樣記著，恢復時搜尋「【暫停】」。

### 使用者相關

- `GET /api/user/profile` - 自己的資料（唯讀）
- `GET /api/user/parent-messages` - 學生：家長最近 7 天簽到時寫給我的話（首頁「家長的話」）；`?all=1` 回全部（一次 50 筆，還有更早的就帶 `&until=<older>` 再問）
- `GET /api/menu/serving-sheet` - 打菜志工表：本班今天每位同學每道菜打多少、各體位人數、全班合計（本班午餐長、導師；管理員用 `classId` 指定）
- `GET /api/admin/export/serving?date=&range=day|week` - 打菜志工表 Excel（管理員；逐人列出，一週時一天一張工作表）
- `GET /api/task/survey-today` - 學生：今天的菜色問卷交了沒（每日任務完成提示用）
- `GET /api/admin/records/purge-preview?from=&to=&kinds=` - 依日期清除紀錄的預覽（各幾筆會刪、幾筆保留）
- `DELETE /api/admin/records` - 依日期清除紀錄：body `{ from, to, kinds: [...], password }`，
  kinds 是 `rewards`、`plates`、`weighing`、`readings`、`surveys`、`signins`；ESG 幣不動（見 `lib/purge.js`）

## 🔐 認證方式

登入成功後拿到後端簽的 JWT，之後每個請求都帶：

```
Authorization: Bearer <登入回傳的 token>
```

token 只含 uid 與 tokenVersion，7 天到期。角色、班級、是否停用每個請求都從 `users` 重讀；
重設密碼時 tokenVersion +1，舊 token 立即失效。

## 🛡️ 安全性

- 密碼用 bcrypt 雜湊存在 `users`，規則在 `lib/credentials.js`（至少 8 字、不能和帳號相同、擋常見密碼）
- JWT 規則在 `lib/authToken.js`：固定 HS256；`JWT_SECRET` 沒設、太短或照抄範例時拒絕啟動（只有連模擬器時放行）
- 登入失敗不透露帳號存不存在；帳密錯誤依「帳號＋IP」與「帳號」計次（`lib/rateLimit.js`）
- Helmet 安全標頭（CSP 只允許自己的網域）、CORS 限制來源
- 所有關鍵邏輯在後端執行；Firestore 規則全部拒絕，瀏覽器無法直接讀寫

## 📊 Firestore 資料表

集合名稱的唯一來源是 `config/schema.js` 的 `COL`。

## 🧪 測試 API

使用 curl 或 Postman 測試 API：

```bash
# 健康檢查
curl http://localhost:3000/health

# 登入
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"account":"（學號或家長 Email）","password":"（密碼）"}'
```

## 📝 注意事項

1. **Service Account Key 安全：** 絕對不要將 `service-account-key.json` 提交到版本控制系統
2. **環境變數：** 生產環境應使用安全的環境變數管理方式
3. **CORS 設定：** 部署時需要更新 CORS 來源為實際的前端網域
4. **速率限制：** 根據實際需求調整速率限制參數

## 🚀 部署

### 使用 PM2 部署

```bash
npm install -g pm2
pm2 start server.js --name food-guardian-api
pm2 save
pm2 startup
```

### 使用 Docker 部署（可選）

建立 `Dockerfile`：

```dockerfile
FROM node:18-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .
EXPOSE 3000
CMD ["npm", "start"]
```

建構和執行：

```bash
docker build -t food-guardian-api .
docker run -p 3000:3000 food-guardian-api
```

## 📞 支援

如有問題，請聯繫開發團隊。
