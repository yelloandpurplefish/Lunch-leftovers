/**
 * 今日菜單每道菜的建議打菜量（使用者指定，2026-12-14）。
 *
 *   主食          每人 stapleG 公克（預設 180 g）
 *   主菜          1 匙
 *   副菜一、副菜二  各 1 匙；體位過重少半匙、過輕多半匙
 *   蔬菜          1 匙
 *   湯品          1 碗
 *
 * 只有兩道副菜依體位增減，其他固定。一匙是 scoopG 公克（預設 150 g），
 * 換成公克只在團膳建議供應量（controllers/exportController.js）用到。
 * 體位判定沿用 lib/bmi.js（衛福部兒童及青少年 BMI 建議值，依年齡、性別）；
 * 建議攝取熱量（正常 774、過重／過輕 ±50 大卡）是另一個顯示，這裡不動它。
 */
const { SERVING } = require('../config/schema');
const { UNDERWEIGHT, OVERWEIGHT } = require('./bmi');

const DEFAULT_SCOOP_G = 150;
const DEFAULT_STAPLE_G = 180;

/** 0.5 → 「半匙」、1 → 「1 匙」、1.5 → 「1 匙半」。 */
function scoopWords(n) {
  const halves = Math.round(Number(n) * 2);
  if (halves <= 0) return '0 匙';
  if (halves === 1) return '半匙';
  const whole = Math.floor(halves / 2);
  return halves % 2 ? `${whole} 匙半` : `${whole} 匙`;
}

const positive = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);

/**
 * 某個體位在某個菜單欄位的建議量。
 * @returns {{unit:'grams'|'scoops'|'bowls', amount:number, standard:number, grams:number|null}|null}
 *   amount／standard 的單位跟 unit 一樣；grams 是換算成公克（湯品沒有，回 null）
 */
function amountFor(slot, category, { scoopG, stapleG } = {}) {
  const rule = SERVING.bySlot[slot];
  if (!rule) return null;
  const scoop = positive(scoopG, DEFAULT_SCOOP_G);
  if (rule.unit === 'grams') {
    const g = positive(stapleG, DEFAULT_STAPLE_G);
    return { unit: 'grams', amount: g, standard: g, grams: g };
  }
  if (rule.unit === 'bowls') {
    return { unit: 'bowls', amount: rule.base, standard: rule.base, grams: null };
  }
  let n = rule.base;
  if (rule.bmi && category === OVERWEIGHT) n = rule.base - SERVING.bmiStepScoop;
  if (rule.bmi && category === UNDERWEIGHT) n = rule.base + SERVING.bmiStepScoop;
  return { unit: 'scoops', amount: n, standard: rule.base, grams: n * scoop };
}

function amountText(a) {
  if (!a) return null;
  if (a.unit === 'grams') return `${a.amount} g`;
  if (a.unit === 'bowls') return `${a.amount} 碗`;
  return scoopWords(a.amount);
}

/**
 * @param {Array<{slot:string}>} dishes  當日菜單
 * @param {{category?:string|null, scoopG?:number, stapleG?:number}} opts
 *        category：這個人的體位（過輕／正常／過重；沒有資料是 null，照一般份量）
 * @returns {{dishes:Array, summary:object}}
 *   每道菜多一個 serving：{ unit, amount, text, standardText, change:'more'|'less'|null, changeText }
 *   不在六個欄位裡的菜 serving 是 null
 */
function servingPlan(dishes, { category = null, scoopG, stapleG } = {}) {
  const list = Array.isArray(dishes) ? dishes : [];
  const opts = { scoopG, stapleG };
  const adjusted = [];
  const out = list.map((d) => {
    const a = amountFor(d.slot, category, opts);
    if (!a) return { ...d, serving: null };
    const change = a.amount > a.standard ? 'more' : a.amount < a.standard ? 'less' : null;
    if (change) adjusted.push(d.slot);
    return {
      ...d,
      serving: {
        unit: a.unit,
        amount: a.amount,
        text: amountText(a),
        standardText: amountText({ ...a, amount: a.standard }),
        change,
        changeText: change ? `${category}：${change === 'more' ? '多' : '少'}${scoopWords(Math.abs(a.amount - a.standard))}` : null,
      },
    };
  });
  return {
    dishes: out,
    summary: {
      scoopG: positive(scoopG, DEFAULT_SCOOP_G),
      stapleG: positive(stapleG, DEFAULT_STAPLE_G),
      category: category || null,
      adjusted,
    },
  };
}

module.exports = { servingPlan, amountFor, amountText, scoopWords };
