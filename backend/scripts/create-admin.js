#!/usr/bin/env node
/**
 * 建立第一位管理員（一次性）。
 *
 *   本機：  cd backend && npm run create-admin
 *   Docker：docker compose exec api npm run create-admin
 *
 * 為什麼需要：學生從名冊同步、家長自己註冊，老師、技術員、管理員只能由管理員在面板新增，
 * 所以正式環境的**第一位**管理員沒有地方可以建。這支指令在伺服器的終端機上問帳號、姓名、
 * 密碼，用跟管理員面板一樣的規則與寫法建出來（帳號索引與帳號在同一個 transaction 寫入）。
 *
 * 規則：
 *  · 已經有在籍的管理員（測試帳號不算）就拒絕，請改用管理員面板「帳號」→「＋ 新增帳號」。
 *    所有管理員都登不進去時，才加 --force 再建一位：npm run create-admin -- --force
 *  · 密碼只從鍵盤輸入、畫面上不顯示，也不收指令參數（參數會留在 shell 的歷史紀錄裡）。
 *  · 寫入前印出要寫到哪個資料庫（模擬器或正式專案），要輸入 yes 才建立。
 *
 * 能執行這支指令的人本來就拿得到 .env 裡的資料庫金鑰，所以它沒有放寬任何權限，
 * 只是讓「建第一位管理員」不必手動改資料庫。
 */
const path = require('path');
const readline = require('readline');

// 本機從 backend/.env 讀設定；Docker 裡沒有 .env，設定來自 docker-compose 的環境變數
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { db, admin, ready } = require('../config/firebase');
const { COL, ROLES } = require('../config/schema');
const credentials = require('../lib/credentials');
const { createUserWithAccount } = require('../controllers/authController');

const FORCE = process.argv.includes('--force');

class Cancelled extends Error {}

// ── 輸入 ────────────────────────────────────────────────────────────

/**
 * 隱藏輸入的按鍵處理（純函式，方便測試）：Enter 結束、Backspace 刪一個字、Ctrl+C 取消，
 * 其他控制字元忽略。方向鍵、Home 這類按鍵送來的是「ESC [ A」一整串，整串丟掉，
 * 不然看不見的「[A」會被算進密碼裡。回傳 { value, done, cancel }。
 */
function feedHidden(value, chunk) {
  for (const ch of chunk) {
    if (ch === '\r' || ch === '\n') return { value, done: true, cancel: false };
    if (ch === '\u0003') return { value, done: true, cancel: true };
    if (ch === '\u001b') break;
    if (ch === '\u007f' || ch === '\b') { value = Array.from(value).slice(0, -1).join(''); continue; }
    if (ch < ' ') continue;
    value += ch;
  }
  return { value, done: false, cancel: false };
}

/** 在真的終端機上：一般問題用 readline，密碼用 raw mode 自己讀，畫面上什麼都不顯示。 */
function terminalPrompter() {
  return {
    ask(question) {
      return new Promise((resolve, reject) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.on('SIGINT', () => { rl.close(); reject(new Cancelled()); });
        rl.question(question, (answer) => { rl.close(); resolve(answer); });
      });
    },
    askHidden(question) {
      return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        let value = '';
        process.stdout.write(question);
        stdin.setRawMode(true);
        stdin.setEncoding('utf8');
        stdin.resume();
        const onData = (chunk) => {
          const r = feedHidden(value, chunk);
          value = r.value;
          if (!r.done) return;
          stdin.removeListener('data', onData);
          stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          if (r.cancel) reject(new Cancelled());
          else resolve(value);
        };
        stdin.on('data', onData);
      });
    },
    close() {},
  };
}

/**
 * 不是終端機（輸入是導進來的，或 Git Bash 這類沒有 TTY 的視窗）：一行一行讀，沒辦法隱藏。
 * 在 Git Bash 請改用 PowerShell 或 cmd，或用 winpty 執行，打密碼時才不會顯示出來。
 */
function linePrompter() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  let warned = false;
  const next = async (question) => {
    process.stdout.write(question);
    const { value, done } = await lines.next();
    if (done) throw new Cancelled();
    process.stdout.write('\n');
    return value;
  };
  return {
    ask: next,
    async askHidden(question) {
      if (!warned) {
        warned = true;
        console.log('（這個視窗不是一般終端機，沒辦法隱藏輸入：打的密碼可能會顯示在畫面上。'
          + '建議改在 PowerShell 或 cmd 執行。）');
      }
      return next(question);
    },
    close: () => rl.close(),
  };
}

// ── 主流程 ──────────────────────────────────────────────────────────

async function existingAdmins() {
  const snap = await db.collection(COL.users).where('role', '==', ROLES.ADMIN).get();
  const active = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((u) => u.isActive !== false);
  return {
    real: active.filter((u) => !u.isTestAccount),
    test: active.filter((u) => u.isTestAccount),
  };
}

async function askAccount(p) {
  for (;;) {
    const account = String(await p.ask('帳號：')).trim();
    const error = credentials.checkAccount(account);
    if (error) { console.log(`  ✗ ${error}`); continue; }
    const taken = await db.collection(COL.accountIndex).doc(account.toLowerCase()).get();
    if (taken.exists) { console.log('  ✗ 這個帳號已經有人用了，換一個'); continue; }
    return account;
  }
}

async function askName(p) {
  for (;;) {
    const name = String(await p.ask('姓名（顯示在畫面上）：')).trim();
    if (!name) { console.log('  ✗ 請填寫姓名'); continue; }
    if (name.length > 40) { console.log('  ✗ 姓名太長（最多 40 字）'); continue; }
    return name;
  }
}

async function askPassword(p, account) {
  console.log(`密碼規則：${credentials.MIN_LENGTH}–${credentials.MAX_LENGTH} 個字元，不能跟帳號一樣、不能是常見密碼。輸入時畫面不會顯示。`);
  for (;;) {
    const password = await p.askHidden('密碼：');
    const error = credentials.checkPassword(password, { account });
    if (error) { console.log(`  ✗ ${error}`); continue; }
    const again = await p.askHidden('再輸入一次密碼：');
    if (again !== password) { console.log('  ✗ 兩次輸入的密碼不一樣，請重新輸入'); continue; }
    return password;
  }
}

async function main() {
  if (!ready) {
    console.error('連不上 Firestore，沒有建立任何帳號。請先確認 backend/.env（或 Docker 的環境變數）。');
    return 1;
  }
  const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
  const project = admin.app().options.projectId;
  const target = emulator ? `模擬器（${process.env.FIRESTORE_EMULATOR_HOST}，專案 ${project}）` : `正式資料庫（專案 ${project}）`;

  console.log('\n建立管理員帳號');
  console.log(`寫入位置：${target}\n`);

  const { real, test } = await existingAdmins();
  if (real.length && !FORCE) {
    console.log(`已經有 ${real.length} 位管理員：${real.map((u) => u.account || u.id).join('、')}`);
    console.log('請用其中一位登入，到管理員專區「帳號」→「＋ 新增帳號」建立，不必用這支指令。');
    console.log('如果所有管理員都登不進去，才加 --force 再建一位：npm run create-admin -- --force');
    return 1;
  }
  if (real.length) console.log(`⚠️  已經有管理員（${real.map((u) => u.account || u.id).join('、')}），因為加了 --force 仍會再建一位。\n`);
  const testWarning = test.length
    ? `⚠️  資料庫裡有測試用的管理員帳號（${test.map((u) => u.account || u.id).join('、')}），它們共用一組測試密碼。`
      + '\n   建好之後請用新帳號登入，到「帳號」把它們停用或刪除。'
    : '';
  if (testWarning) console.log(testWarning + '\n');

  const p = process.stdin.isTTY && process.stdout.isTTY ? terminalPrompter() : linePrompter();
  try {
    const account = await askAccount(p);
    const displayName = await askName(p);
    const password = await askPassword(p, account);

    console.log(`\n即將在${target}建立管理員「${displayName}」（帳號 ${account}）。`);
    const ok = String(await p.ask('確定請輸入 yes：')).trim().toLowerCase();
    if (ok !== 'yes') {
      console.log('已取消，沒有建立任何帳號。');
      return 1;
    }

    const serverTime = admin.firestore.FieldValue.serverTimestamp();
    const userId = db.collection(COL.users).doc().id;
    await createUserWithAccount({
      userId,
      account,
      userData: {
        userId,
        role: ROLES.ADMIN,
        account,
        email: credentials.isEmail(account) ? account : null,
        displayName,
        passwordHash: await credentials.hash(password),
        passwordSetBy: 'console',
        tokenVersion: 0,
        isActive: true,
        createdBy: 'console',
        createdAt: serverTime,
      },
    });

    console.log(`\n✅ 已建立管理員：${account}`);
    console.log('   用這個帳號登入網站；其他老師、技術員、管理員請在管理員專區「帳號」新增。');
    if (testWarning) console.log('\n' + testWarning);
    return 0;
  } catch (error) {
    if (error instanceof Cancelled) {
      console.log('\n已取消，沒有建立任何帳號。');
      return 1;
    }
    if (error.status === 409) {
      console.log(`\n✗ ${error.message}（剛好被別人用走了），沒有建立帳號，請重新執行。`);
      return 1;
    }
    throw error;
  } finally {
    p.close();
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error('建立管理員失敗：', error.message);
      process.exit(1);
    });
}

module.exports = { feedHidden };
