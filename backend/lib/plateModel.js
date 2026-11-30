/**
 * 個人餐盤辨識模型：TensorFlow.js 影像分類（MobileNetV2 底的四級分類）。
 *
 * 流程只需要一張照片：學生吃完拍自己的餐盤 → 這裡判斷剩多少 →
 * controllers/plateController.js 依剩餘量給回饋與 ESG 幣。
 * 模型在**後端**跑，不在學生手機上：結果學生改不了，依結果發 ESG 幣才可信。
 *
 * ## 介面（controller 只依賴這兩支）
 *
 *   modelStatus()          → { ready, mode, note, version }
 *   analyzePlate(buffer)   → { leftoverRatio, label, confidence, mode, modelVersion }
 *                             leftoverRatio：0＝吃光、1＝原封不動
 *
 * ## 模型檔：backend/models/plate-classifier/
 *
 *   model.json + group1-shard*.bin   TF.js layers-model（Keras 轉出）
 *   metadata.json                    輸入大小、正規化方式、類別名稱（例如 "4-20%"）
 *
 * 換模型＝把新的轉檔結果整包放進同一個資料夾再重啟。類別名稱必須是「下限-上限%」，
 * 而且每一類要剛好落在 config/schema.js 的一個餐盤級距裡（PLATE.tiers），載入時會檢查，
 * 對不上就拒絕載入，不會亂發幣。
 *
 * ## 執行環境
 *
 *   @tensorflow/tfjs-backend-wasm   推論。純 WebAssembly，Windows、Docker、Render 都不必編譯
 *   sharp                           解 JPEG / PNG / WebP、轉正方向、縮成模型要的大小
 *
 * 伺服器啟動時就先載入並暖機（preload），第一位學生不必多等。
 *
 * ## 模式
 *
 *   model  真的模型（預設）
 *   stub   開發用假結果：只在連模擬器且明講 PLATE_MODEL_STUB=true 時（測試要可預期的結果）
 *   error  模型載入失敗 → 拍照回 503，詳細原因只寫在伺服器日誌
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { plateTier } = require('../config/schema');
const { plateStubEnabled } = require('./runtimeFlags');

const MODEL_DIR = path.join(__dirname, '..', 'models', 'plate-classifier');

/** 解碼前的像素上限：照片上限 3 MB，但壓得很扁的 PNG 解開可能有上億像素，會把記憶體吃光。 */
const MAX_INPUT_PIXELS = 25_000_000;

const fail = (status, message) => Object.assign(new Error(message), { status });

// ── 開發用假結果 ────────────────────────────────────────────────

/** 假結果用的類別（順序固定：測試靠照片雜湊挑出想要的級距）。 */
const STUB_CLASSES = [
  { className: 'stub-clean', label: '吃光', pct: 0 },
  { className: 'stub-little', label: '剩一點', pct: 15 },
  { className: 'stub-half', label: '剩一半', pct: 40 },
  { className: 'stub-most', label: '剩很多', pct: 75 },
];

/**
 * 假結果：由照片內容決定（同一張照片永遠同一個結果，測試才好比對），
 * 不是亂數，也完全不看照片裡有什麼。
 */
function stubAnalyze(image) {
  const h = crypto.createHash('sha256').update(image).digest();
  const c = STUB_CLASSES[h[0] % STUB_CLASSES.length];
  return {
    leftoverRatio: c.pct / 100,
    label: c.label,
    confidence: Math.round((0.55 + (h[1] / 255) * 0.4) * 1000) / 1000,
    mode: 'stub',
    modelVersion: 'stub',
  };
}

// ── 真的模型 ────────────────────────────────────────────────────

let loading = null;   // Promise<loaded>，同時來的請求共用同一次載入
let loaded = null;    // { model, size, classes, version, tf }
let lastError = null;

/** "4-20%" → { lo: 4, hi: 20 }；格式不對回 null。 */
function parseRange(name) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*[-–~]\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(String(name));
  if (!m) return null;
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  return lo <= hi && hi <= 100 ? { lo, hi } : null;
}

/**
 * metadata 的類別 → 每一類的區間、中點與對應的餐盤級距。
 * 級距是發幣的依據，所以對應一定要明確：每類的中點落在哪個級距就是哪個級距，
 * 而且不同類不能落進同一個級距（那代表類別表和級距表已經對不起來了）。
 */
function mapClasses(names) {
  if (!Array.isArray(names) || names.length < 2) throw new Error('metadata.json 的 classes 至少要有兩類');
  const seen = new Set();
  return names.map((name) => {
    const r = parseRange(name);
    if (!r) throw new Error(`類別名稱「${name}」不是「下限-上限%」的格式`);
    const mid = (r.lo + r.hi) / 2;
    const tier = plateTier(mid);
    if (seen.has(tier.level)) throw new Error(`類別「${name}」和別的類別落在同一個級距「${tier.label}」`);
    seen.add(tier.level);
    return { name, lo: r.lo, hi: r.hi, mid, tier };
  });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(MODEL_DIR, file), 'utf8'));
}

async function loadModel() {
  const started = Date.now();
  const meta = readJson('metadata.json');
  const manifest = readJson('model.json');
  const classes = mapClasses(meta.classes);
  const size = Number(meta.imageSize);
  if (!Number.isInteger(size) || size < 32) throw new Error('metadata.json 的 imageSize 不正確');

  // 權重：照 manifest 的順序把分片接起來
  const specs = [];
  const shards = [];
  for (const group of manifest.weightsManifest || []) {
    specs.push(...group.weights);
    for (const p of group.paths) shards.push(fs.readFileSync(path.join(MODEL_DIR, path.basename(p))));
  }
  const all = Buffer.concat(shards);
  const weightData = all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength);

  // 版本＝模型名＋檔案雜湊：結果上會記著是哪一版模型判的，之後校正模型才分得清
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify(manifest.modelTopology)).update(all)
    .digest('hex').slice(0, 10);
  const version = `${meta.modelName || 'plate-classifier'}@${hash}`;

  const tf = require('@tensorflow/tfjs-core');
  const tfl = require('@tensorflow/tfjs-layers');
  require('@tensorflow/tfjs-backend-wasm');
  if (tf.getBackend() !== 'wasm') {
    if (!(await tf.setBackend('wasm'))) throw new Error('TensorFlow.js 的 WASM 後端無法啟動');
  }
  await tf.ready();

  const model = await tfl.loadLayersModel(tf.io.fromMemory({
    modelTopology: manifest.modelTopology,
    weightSpecs: specs,
    weightData,
  }));
  const [, h, w, ch] = model.inputs[0].shape;
  if (h !== size || w !== size || ch !== 3) throw new Error(`模型輸入是 ${h}×${w}×${ch}，和 metadata 的 ${size}×${size}×3 不符`);
  if (model.outputs[0].shape[1] !== classes.length) {
    throw new Error(`模型輸出 ${model.outputs[0].shape[1]} 類，metadata 列了 ${classes.length} 類`);
  }

  // 暖機：第一次推論要編譯 WASM kernel，先跑一次空白圖，別讓第一位學生等
  const warm = tf.tidy(() => model.predict(tf.zeros([1, size, size, 3])));
  await warm.data();
  warm.dispose();

  return { model, size, classes, version, tf, ms: Date.now() - started };
}

function ensureLoaded() {
  if (loaded) return Promise.resolve(loaded);
  if (!loading) {
    loading = loadModel().then((m) => {
      loaded = m;
      lastError = null;
      return m;
    }, (err) => {
      lastError = err;
      loading = null;   // 下一次呼叫會再試
      throw err;
    });
  }
  return loading;
}

/**
 * 伺服器啟動時呼叫：先在背景載入，結果寫日誌。不拋錯（載入失敗時拍照會回 503）。
 */
async function preload(env = process.env) {
  if (plateStubEnabled(env)) return null;
  try {
    const m = await ensureLoaded();
    console.log(`🍽️ 餐盤辨識模型已載入：${m.version}（${m.classes.map((c) => c.name).join('、')}，${m.ms} ms）`);
    return m;
  } catch (err) {
    console.error('❌ 餐盤辨識模型載入失敗（學生拍照會暫停）：', err.message);
    return null;
  }
}

/**
 * 照片 → 模型輸入（1×size×size×3，像素 / 127.5 − 1）。
 *
 * 縮圖方式照 Keras 的預設：直接拉伸成正方形，不裁切、不補邊。
 * 訓練時若改用裁切或補邊，這裡要跟著改，不然準確度會掉而且看不出來。
 */
async function toInput(image, size) {
  const sharp = require('sharp');
  let raw;
  try {
    raw = await sharp(image, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()                       // 依 EXIF 轉正（手機直拍的照片）
      .toColourspace('srgb')
      .removeAlpha()
      .resize(size, size, { fit: 'fill' })
      .raw()
      .toBuffer();
  } catch (err) {
    throw fail(400, '照片無法讀取，請重拍一張');
  }
  if (raw.length !== size * size * 3) throw fail(400, '照片無法讀取，請重拍一張');
  const input = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) input[i] = raw[i] / 127.5 - 1;
  return input;
}

/** 模型的原始輸出：[{ className, probability }]，機率由高到低。 */
async function classify(image) {
  const m = await ensureLoaded();
  const input = await toInput(image, m.size);
  const out = m.tf.tidy(() => m.model.predict(m.tf.tensor4d(input, [1, m.size, m.size, 3])));
  let probs;
  try {
    probs = Array.from(await out.data());
  } finally {
    out.dispose();
  }
  return {
    loaded: m,
    predictions: m.classes
      .map((c, i) => ({ className: c.name, probability: Number(probs[i]) || 0 }))
      .sort((a, b) => b.probability - a.probability),
  };
}

/**
 * 原始輸出 → { leftoverRatio, label, confidence }。
 *
 * 級距看機率最高的那一類（發幣依據，不能被其他類拉偏）。
 * 「剩約幾 %」用各類中點的機率加權平均，再夾回這一類對應的級距：
 * 給學生和老師一個比「4–20%」更直覺的數字，但級距永遠跟模型最有把握的那一類一致。
 */
function toLeftover(predictions, classes) {
  const top = Array.isArray(predictions) ? predictions[0] : null;
  const cls = top && classes.find((c) => c.name === top.className);
  if (!cls) throw fail(502, '辨識結果無法解讀');
  const total = predictions.reduce((s, p) => s + p.probability, 0) || 1;
  const expected = predictions.reduce((s, p) => {
    const c = classes.find((x) => x.name === p.className);
    return s + (c ? c.mid * p.probability : 0);
  }, 0) / total;
  const pct = Math.min(cls.tier.maxPct, Math.max(cls.tier.minPct, Math.round(expected)));
  return {
    leftoverRatio: pct / 100,
    label: cls.name,
    confidence: Math.round(Number(top.probability || 0) * 1000) / 1000,
  };
}

function modelStatus(env = process.env) {
  if (plateStubEnabled(env)) {
    return { ready: true, mode: 'stub', note: '開發用假結果（PLATE_MODEL_STUB=true），不是模型判斷的', version: 'stub' };
  }
  if (loaded) return { ready: true, mode: 'model', note: '餐盤辨識模型已就緒', version: loaded.version };
  if (lastError) return { ready: false, mode: 'error', note: '餐盤辨識模型載入失敗', version: null };
  // 載入中（或還沒開始）：拍照時會等它載完，所以按鈕不必鎖
  return { ready: true, mode: 'model', note: '餐盤辨識模型載入中', version: null };
}

async function analyzePlate(image, env = process.env) {
  if (plateStubEnabled(env)) return stubAnalyze(image);
  let result;
  try {
    result = await classify(image);
  } catch (err) {
    if (err.status) throw err;
    console.error('餐盤辨識模型無法使用：', err.message);
    throw fail(503, '餐盤辨識模型暫時無法使用，請稍後再試');
  }
  return {
    ...toLeftover(result.predictions, result.loaded.classes),
    mode: 'model',
    modelVersion: result.loaded.version,
  };
}

module.exports = { modelStatus, analyzePlate, preload, mapClasses, toLeftover, parseRange, MODEL_DIR, STUB_CLASSES };
