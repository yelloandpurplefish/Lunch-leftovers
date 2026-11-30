/**
 * 今日菜單的建議打菜量：每道菜「建議打幾匙」。
 *
 * ## 三層，各有依據
 *
 * 1. **一般份量**＝這道菜的每人份量（dishes.portionG，公克），由廚房／營養師依
 *    教育部「學校午餐食物內容及營養基準」（109.12.28 修訂）設計。
 *    換成匙數：份量 ÷ 一匙幾公克（管理員面板可調，預設 150 g），算到 1/8 匙。
 *
 * 2. **要增減多少熱量**＝原有的建議攝取熱量機制（lib/bmi.js，沒有改）：
 *    體位依衛福部「兒童及青少年生長身體質量指數建議值」（102.06.11）依年齡、性別判定，
 *    正常 = 基準（預設 774 大卡，約是營養基準國小 4–6 年級 720–830 大卡的中間值），
 *    過重 −50、過輕 +50 大卡（724–824 仍在 720–830 之內）。
 *    打菜量直接從這個差額推出來，所以畫面上的熱量和匙數永遠講同一件事。
 *
 * 3. **這些熱量由哪幾道菜負擔**（config/schema.js 的 SERVING.shares）：
 *    · 過重：只減主食。國健署兒童肥胖防治建議多吃蔬菜、瘦肉等低熱量高營養密度的食物，
 *      「飯跟蔬菜一樣多、豆魚蛋肉一掌心」——成長中的蛋白質與蔬菜不減
 *    · 過輕：主食 6 成、主菜 4 成。比照營養基準本身由國小高年級到國中、熱量往上加時的
 *      配法：全穀雜糧 +0.75 份、豆魚蛋肉 +0.5 份，蔬菜與油脂不變（約 58%：42%）
 *    熱量換成公克用食物代換表（SERVING.kcalPerG）。
 *
 * ## 計算
 *
 *   要負擔的熱量 = 差額 × 比例（同一類有兩道菜就平分）
 *   建議公克     = 一般份量 + 要負擔的熱量 ÷ 每公克熱量
 *   建議匙數     = 建議公克 ÷ 一匙幾公克，四捨五入到 1/8 匙
 *
 * 四捨五入之後的差異才是畫面上的「多／少幾匙」：±50 大卡大約是 1/8 匙的飯，
 * 所以多半只有主食會變；過輕時主菜分到的 20 大卡（約 10 g）常常不到 1/8 匙，就照一般份量。
 * 這是刻意的——比 1/8 匙更細的差異，打菜時本來就做不到。
 */
const { SERVING, SLOT_CATEGORY } = require('../config/schema');

const FRACTION = ['', '1/8', '1/4', '3/8', '1/2', '5/8', '3/4', '7/8'];

/** 以 1/8 匙為單位的數量 → 「3/4」「1」「1 又 3/8」。 */
function scoopText(steps) {
  const per = SERVING.stepsPerScoop;
  const n = Math.max(0, Math.round(Number(steps) || 0));
  const whole = Math.floor(n / per);
  const frac = FRACTION[n % per];
  if (!whole) return frac || '0';
  return frac ? `${whole} 又 ${frac}` : String(whole);
}

/** 公克 → 幾個 1/8 匙。有份量就至少 1/8 匙，不會顯示成 0。 */
function toSteps(grams, scoopG) {
  const g = Number(grams);
  if (!(g > 0)) return 0;
  return Math.max(1, Math.round((g / scoopG) * SERVING.stepsPerScoop));
}

/** 這道菜在營養上算哪一類：以它在菜單上的位置為準（主食格就是主食）。 */
function categoryOf(d) {
  return SLOT_CATEGORY[d.slot] || d.category || null;
}

/**
 * 增減的熱量由哪幾類負擔。菜單上沒有那一類（或沒有份量）時，
 * 把它的比例按比例分給其他有的類別；一類都沒有就不調整。
 */
function sharesFor(kcalDelta, dishes) {
  if (!kcalDelta) return {};
  const table = kcalDelta < 0 ? SERVING.shares.less : SERVING.shares.more;
  const present = Object.keys(table).filter((c) => SERVING.kcalPerG[c]
    && dishes.some((d) => categoryOf(d) === c && Number(d.portionG) > 0));
  const total = present.reduce((s, c) => s + table[c], 0);
  const out = {};
  for (const c of present) out[c] = table[c] / total;
  return out;
}

/**
 * @param {Array<{slot:string, category?:string, portionG:number|null}>} dishes  當日菜單
 * @param {{kcalDelta?:number, scoopG?:number}} opts
 *        kcalDelta：建議熱量 − 基準熱量（過重 −50、過輕 +50；正常或沒有體位資料 0）
 * @returns {{dishes:Array, summary:{scoopG:number, kcalDelta:number, estKcalDelta:number, adjusted:string[]}}}
 *   每道菜多一個 serving：{ standard, advised, change, changeText }（匙數文字；change 以 1/8 匙為單位）
 *   沒有份量的菜 serving 為 null
 */
function servingPlan(dishes, { kcalDelta = 0, scoopG } = {}) {
  const g = Number(scoopG) > 0 ? Number(scoopG) : 150;
  const delta = Number(kcalDelta) || 0;
  const list = Array.isArray(dishes) ? dishes : [];
  const shares = sharesFor(delta, list);
  const countOf = (c) => list.filter((d) => categoryOf(d) === c && Number(d.portionG) > 0).length;

  let estKcal = 0;
  const out = list.map((d) => {
    const portion = Number(d.portionG) || 0;
    if (!(portion > 0)) return { ...d, serving: null };
    const cat = categoryOf(d);
    const standardSteps = toSteps(portion, g);
    let advisedG = portion;
    if (shares[cat]) {
      const kcal = (delta * shares[cat]) / countOf(cat);
      advisedG = Math.max(0, portion + kcal / SERVING.kcalPerG[cat]);
    }
    const advisedSteps = toSteps(advisedG, g);
    const change = advisedSteps - standardSteps;
    if (change && SERVING.kcalPerG[cat]) {
      estKcal += change * (g / SERVING.stepsPerScoop) * SERVING.kcalPerG[cat];
    }
    return {
      ...d,
      serving: {
        standard: scoopText(standardSteps),
        advised: scoopText(advisedSteps),
        change,
        changeText: change ? `${change > 0 ? '多' : '少'}打 ${scoopText(Math.abs(change))} 匙` : null,
      },
    };
  });

  return {
    dishes: out,
    summary: { scoopG: g, kcalDelta: delta, estKcalDelta: Math.round(estKcal), adjusted: Object.keys(shares) },
  };
}

module.exports = { servingPlan, scoopText, toSteps, categoryOf };
