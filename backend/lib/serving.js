/**
 * 今日菜單每道菜的建議打菜量（使用者指定，2026-12-14；主食與湯 2026-12-27 改）。
 *
 *   主食          每人 2 飯匙，共 stapleG 公克（預設 130 g）
 *   主菜          1 匙（150 g）
 *   副菜一、副菜二  各 1 匙（150 g）；體位過重少半匙、過輕多半匙
 *   蔬菜          1 匙（150 g）
 *   湯品          1 碗（150 g）
 *
 * 只有兩道副菜依體位增減，其他固定。一匙是 scoopG 公克（預設 150 g），
 * 換成公克只在團膳建議供應量（controllers/exportController.js）用到；湯的團膳量算碗數。
 * 體位判定沿用 lib/bmi.js（衛福部兒童及青少年 BMI 建議值，依年齡、性別）；
 * 建議攝取熱量（正常 774、過重／過輕 ±50 大卡）是另一個顯示，這裡不動它。
 *
 * 同一套份量用在四個地方，數字一定一致：首頁的今日菜單（個人）、團膳建議供應量（Excel）、
 * 打菜志工表（午餐長與導師頁面、Excel，見 servingSheet）。
 */
const { SERVING } = require('../config/schema');
const { intakeAdvice, UNDERWEIGHT, NORMAL, OVERWEIGHT } = require('./bmi');

const DEFAULT_SCOOP_G = 150;
const DEFAULT_STAPLE_G = 130;

/** 沒有身高體重的學生、班級人數比名冊多出來的人：照一般份量。 */
const NO_DATA = '無體位資料';

/** 單位的字：飯匙、匙、碗。 */
const UNIT_WORD = { rice: '飯匙', scoops: '匙', bowls: '碗' };

/** 0.5 → 「半匙」、1 → 「1 匙」、1.5 → 「1 匙半」；word 換成「飯匙」就是飯匙。 */
function countWords(n, word = '匙') {
  const halves = Math.round(Number(n) * 2);
  if (halves <= 0) return `0 ${word}`;
  if (halves === 1) return `半${word}`;
  const whole = Math.floor(halves / 2);
  return halves % 2 ? `${whole} ${word}半` : `${whole} ${word}`;
}
const scoopWords = (n) => countWords(n, '匙');

const positive = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);

/**
 * 某個體位在某個菜單欄位的建議量。
 * @returns {{unit:'rice'|'scoops'|'bowls', amount:number, standard:number, grams:number}|null}
 *   amount／standard 的單位跟 unit 一樣（飯匙、匙、碗）；grams 是這個份量約幾公克
 */
function amountFor(slot, category, { scoopG, stapleG } = {}) {
  const rule = SERVING.bySlot[slot];
  if (!rule) return null;
  if (rule.unit === 'rice') {
    // 主食的公克數是「一個人的主食」總重，不是一飯匙的重量
    return { unit: 'rice', amount: rule.base, standard: rule.base, grams: positive(stapleG, DEFAULT_STAPLE_G) };
  }
  if (rule.unit === 'bowls') {
    return { unit: 'bowls', amount: rule.base, standard: rule.base, grams: rule.base * SERVING.bowlG };
  }
  const scoop = positive(scoopG, DEFAULT_SCOOP_G);
  let n = rule.base;
  if (rule.bmi && category === OVERWEIGHT) n = rule.base - SERVING.bmiStepScoop;
  if (rule.bmi && category === UNDERWEIGHT) n = rule.base + SERVING.bmiStepScoop;
  return { unit: 'scoops', amount: n, standard: rule.base, grams: n * scoop };
}

/** 份量的字：「2 飯匙」「1 匙半」「1 碗」。 */
function amountText(a) {
  if (!a) return null;
  if (a.unit === 'bowls') return `${a.amount} 碗`;
  return countWords(a.amount, UNIT_WORD[a.unit] || '匙');
}

/**
 * @param {Array<{slot:string}>} dishes  當日菜單
 * @param {{category?:string|null, scoopG?:number, stapleG?:number}} opts
 *        category：這個人的體位（過輕／正常／過重；沒有資料是 null，照一般份量）
 * @returns {{dishes:Array, summary:object}}
 *   每道菜多一個 serving：{ unit, amount, grams, text, standardText, change:'more'|'less'|null, changeText }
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
        grams: a.grams,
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
      bowlG: SERVING.bowlG,
      category: category || null,
      adjusted,
    },
  };
}

/**
 * 一班這天有來吃的學生，各體位幾人。
 * @param {Array<{id, isActive, bmi, heightCm, weightKg, age, gender}>} students  這班的學生帳號
 * @param {{whole, absentees:Map, servings:number}} head  lib/attendance.js 的 headcounts() 這班的結果
 * @returns {{正常:number, 過重:number, 過輕:number, 無體位資料:number}}  加起來等於供餐人數
 */
function bodyGroups(students, head, settings) {
  const k = { [NORMAL]: 0, [OVERWEIGHT]: 0, [UNDERWEIGHT]: 0 };
  if (!head.whole) {
    students.forEach((u) => {
      if (u.isActive === false || head.absentees.has(u.id)) return;
      const cat = intakeAdvice(u, settings).category;
      if (cat in k) k[cat] += 1;
    });
  }
  const known = k[NORMAL] + k[OVERWEIGHT] + k[UNDERWEIGHT];
  // 名冊上沒有帳號的人（班級人數比名冊多）和沒有身高體重的人，都照一般份量
  return { ...k, [NO_DATA]: Math.max(0, head.servings - known) };
}

/**
 * 打菜志工表：一班的每道菜，每人建議量（標準、過輕、過重）與全班合計。重點是匙數。
 * @param {Array<{slot, label?, name}>} dishes  當日菜單
 * @param {object} groups  bodyGroups() 的結果（有來吃的人）
 * @returns {Array<{slot, name, unit, unitWord, grams, adjusts, perPerson:{standard, underweight, overweight}, total, totalText}>}
 *   perPerson 每一格是 { amount, text }；grams 是標準份量約幾公克；adjusts＝這道菜依體位增減
 */
function servingSheet(dishes, groups, opts = {}) {
  return (Array.isArray(dishes) ? dishes : []).map((d) => {
    const std = amountFor(d.slot, null, opts);
    if (!std) return null;
    const under = amountFor(d.slot, UNDERWEIGHT, opts);
    const over = amountFor(d.slot, OVERWEIGHT, opts);
    const amountOf = (cat) => (cat === UNDERWEIGHT ? under : cat === OVERWEIGHT ? over : std).amount;
    const total = Object.entries(groups || {}).reduce((sum, [cat, n]) => sum + amountOf(cat) * (Number(n) || 0), 0);
    const cell = (a) => ({ amount: a.amount, text: amountText(a) });
    return {
      slot: d.slot,
      name: d.name,
      unit: std.unit,
      unitWord: UNIT_WORD[std.unit],
      grams: std.grams,
      adjusts: under.amount !== std.amount || over.amount !== std.amount,
      perPerson: { standard: cell(std), underweight: cell(under), overweight: cell(over) },
      total,
      totalText: amountText({ ...std, amount: total }),
    };
  }).filter(Boolean);
}

module.exports = {
  servingPlan, amountFor, amountText, scoopWords, countWords, bodyGroups, servingSheet, NO_DATA, UNIT_WORD,
};
