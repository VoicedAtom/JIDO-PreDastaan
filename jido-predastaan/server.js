'use strict';
/*
 * JIDO PreDastaan - Quiz and Shop server.  No npm packages needed. Node 18 or newer.
 *   node server.js
 * Team page:      http://HOST:3000/
 * Organiser page: http://HOST:3000/organiser   (locked with ORGANISER_KEY)
 *
 * Flow:  load teams -> QUIZ stage (server marks it) -> DESIGN stage (teams plan and see prices and live stock)
 *        -> SHOP stage (teams buy; every purchase reduces the shared stock) -> CLOSED -> handover -> shut the server down.
 * The server is the single source of truth: it serves the quiz, marks every answer, checks every purchase
 * (stock, balance, per-team limit) and stores everything in DATA_DIR/state.json.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* optional .env file (KEY=value per line). Real environment variables win. */
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (e) { /* no .env */ }

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const PORT = +env('PORT', 3000);
const ORG_KEY = env('ORGANISER_KEY', 'JCkPwM');
const EVENT_NAME = env('EVENT_NAME', 'JIDO PreDastaan');
const MAX_PER_BUY = +env('MAX_PER_BUY', 20);   // most units a team can buy in one tap
/* Defaults for settings the organiser can change in the console (until the first purchase). */
const DEFAULTS = {
  baseJc: +env('BASE_JC', 1000),          // JC every team gets, the same for all
  jcPerPoint: +env('JC_PER_POINT', 5),    // each quiz point is multiplied by this and added
  quizCount: +env('QUIZ_COUNT', 0),       // questions per team (0 = every question, in a random order)
  quizSec: +env('QUIZ_SEC', 1200),        // total seconds for the whole quiz paper (per team, from its own start)
};
const GRACE = 3;                          // seconds of network grace on the quiz clock
const TRUST_PROXY = env('TRUST_PROXY', '0') === '1';
const DATA_DIR = env('DATA_DIR', path.join(__dirname, 'data'));
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ITEMS_FILE = env('ITEMS_FILE', path.join(__dirname, 'items.json'));

/* ---------- state ---------- */
const fresh = () => ({
  stage: 'quiz',                      // quiz -> design -> shop -> closed
  paused: false,                      // organiser can freeze buying without changing the stage
  notice: null, nextNo: 1, nextBuy: 1,
  settings: Object.assign({}, DEFAULTS),
  quiz: { questions: [], status: 'idle', manual: {} },   // status: idle | open | closed
  items: [], catVer: 1,               // the shop list: { id, cat, name, qty, price, stock, limit }
  teams: {}, buys: [], adj: {}, handed: {}, log: [],
});
let S = fresh();
try {
  S = Object.assign(fresh(), JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
  S.settings = Object.assign({}, DEFAULTS, S.settings);
  S.quiz = Object.assign(fresh().quiz, S.quiz);
  if (S.stage === 'waiting') S.stage = 'design';
  if (!['quiz', 'design', 'shop', 'closed'].includes(S.stage)) S.stage = 'quiz';
} catch (e) { /* first run */ }
for (const t of Object.values(S.teams)) {
  if (!t.pin) t.pin = String(crypto.randomInt(1000, 10000));
  if (!t.no) t.no = S.nextNo++;
}

let saveTimer = null;
function save() { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 400); }
function saveNow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(S));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) { console.error('Could not save state:', e.message); }
}
function backup(tag) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, `backup-${tag}.json`), JSON.stringify(S)); } catch (e) { /* best effort */ }
}

/* ---------- helpers ---------- */
const slug = n => String(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const fail = (msg, code = 400) => { const e = new Error(msg); e.status = code; return e; };
const round2 = n => Math.round(n * 100) / 100;
const teamByToken = tok => (tok ? Object.values(S.teams).find(t => t.token === tok) : undefined);
const teamByName = n => S.teams[slug(n)] || Object.values(S.teams).find(t => t.name === n);
const tag = t => `T-${String(t.no).padStart(3, '0')}`;
const addLog = e => { S.log.push(Object.assign({ t: Date.now() }, e)); if (S.log.length > 2500) S.log.splice(0, S.log.length - 2500); };
const cleanName = s => String(s || '').trim().replace(/\s+/g, ' ').slice(0, 30);
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.'\-]*$/u;
const beforeBuying = () => { if (S.buys.length) throw fail('Purchases have already been made, so this can no longer be changed. Refund them or reset everything first.'); };

/* ---------- shop list and stock ---------- */
const itemById = id => S.items.find(i => i.id === id);
function soldOf(id) { let n = 0; for (const b of S.buys) if (b.item === id) n += b.n; return n; }
const leftOf = it => Math.max(0, it.stock - soldOf(it.id));
function ownedUnits(name, id) { let n = 0; for (const b of S.buys) if (b.team === name && b.item === id) n += b.n; return n; }
const spent = name => { let s = 0; for (const b of S.buys) if (b.team === name) s += b.total; return s; };
const leftMap = () => {
  const sold = {}; for (const b of S.buys) sold[b.item] = (sold[b.item] || 0) + b.n;
  const m = {}; for (const it of S.items) m[it.id] = Math.max(0, it.stock - (sold[it.id] || 0)); return m;
};

/* A minimal CSV reader (quotes, commas inside quotes, CRLF). */
function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',' || c === '\t' || c === ';') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some(x => x.trim())) rows.push(row); row = []; }
    else cur += c;
  }
  row.push(cur); if (row.some(x => x.trim())) rows.push(row);
  return rows;
}
/* Turn pasted or uploaded text into a list of item objects. Accepts:
   - JSON list of objects: { "category", "name", "price", "stock", "qty", "limit" }
   - JSON list of rows:    [category, name, pieces per pack, stock, price, optional per-team limit]
   - CSV with a header row (category,name,price,stock,qty,limit) or without one (same order as the JSON rows) */
function readItemList(text) {
  const t = String(text || '').trim();
  if (!t) return { raw: [], errors: ['The list is empty.'] };
  if (t[0] === '[' || t[0] === '{') {
    try { let d = JSON.parse(t); if (d && !Array.isArray(d) && Array.isArray(d.items)) d = d.items; if (!Array.isArray(d)) throw 0; return { raw: d, errors: [] }; }
    catch (e) { return { raw: [], errors: ['That is not valid JSON. Check commas, quotes and brackets.'] }; }
  }
  const rows = parseCsv(t);
  if (!rows.length) return { raw: [], errors: ['The list is empty.'] };
  const head = rows[0].map(h => h.trim().toLowerCase());
  if (head.includes('name')) {
    const col = k => head.findIndex(h => h === k || (k === 'category' && h === 'cat') || (k === 'qty' && (h === 'pieces' || h === 'pack')) || (k === 'stock' && h === 'quantity'));
    const ix = { category: col('category'), name: col('name'), price: col('price'), stock: col('stock'), qty: col('qty'), limit: col('limit') };
    if (ix.price < 0 || ix.stock < 0) return { raw: [], errors: ['The header row needs at least: name, price, stock (category, qty and limit are optional).'] };
    const get = (r, k) => (ix[k] >= 0 ? (r[ix[k]] || '').trim() : undefined);
    return { raw: rows.slice(1).map(r => ({ category: get(r, 'category'), name: get(r, 'name'), price: get(r, 'price'), stock: get(r, 'stock'), qty: get(r, 'qty'), limit: get(r, 'limit') })), errors: [] };
  }
  return { raw: rows.map(r => r.map(x => x.trim())), errors: [] };
}
function normItems(raw) {
  const out = [], errors = [], seen = new Set();
  if (raw.length > 500) return { items: [], errors: ['At most 500 items.'] };
  raw.forEach((r, i) => {
    const P = `Item ${i + 1}: `, e = m => errors.push(P + m);
    let o;
    if (Array.isArray(r)) o = { category: r[0], name: r[1], qty: r[2], stock: r[3], price: r[4], limit: r[5] };
    else if (r && typeof r === 'object') o = { category: r.category !== undefined ? r.category : r.cat, name: r.name, qty: r.qty, stock: r.stock, price: r.price, limit: r.limit };
    else return e('is not a row or an object.');
    const name = String(o.name == null ? '' : o.name).trim().slice(0, 80);
    const cat = String(o.category == null || o.category === '' ? 'General' : o.category).trim().slice(0, 40);
    const num = (v, d) => (v === undefined || v === null || v === '' ? d : Number(v));
    const price = num(o.price, NaN), stock = num(o.stock, NaN), qty = num(o.qty, 1), limit = num(o.limit, 0);
    if (!name) return e('has no name.');
    const P2 = `Item ${i + 1} (${name}): `, e2 = m => errors.push(P2 + m);
    if (!Number.isInteger(price) || price < 1 || price > 1e6) e2('price must be a whole number of JC above 0.');
    if (!Number.isInteger(stock) || stock < 0 || stock > 1e5) e2('stock must be a whole number, 0 or more.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 1000) e2('qty (pieces per purchase) must be a whole number, 1 or more.');
    if (!Number.isInteger(limit) || limit < 0 || limit > 1000) e2('limit (per team) must be a whole number, 0 for no limit.');
    const key = slug(cat) + '|' + slug(name);
    if (seen.has(key)) e2('is listed twice in the same category.'); seen.add(key);
    out.push({ cat, name, qty, price, stock, limit });
  });
  if (!raw.length) errors.push('The list is empty.');
  /* Essentials first, then categories in the order they appear. */
  const order = []; out.forEach(x => { if (!order.includes(x.cat)) order.push(x.cat); });
  order.sort((a, b) => (a === 'Essentials' ? 0 : 1) - (b === 'Essentials' ? 0 : 1));
  const items = []; for (const c of order) out.filter(x => x.cat === c).forEach(x => items.push(x));
  items.forEach((x, k) => { x.id = k + 1; });
  return { items, errors };
}
function itemsLoad(text) {
  beforeBuying();
  const rd = readItemList(text), nm = rd.errors.length ? { items: [], errors: rd.errors } : normItems(rd.raw);
  if (nm.errors.length) { const e = fail('The item list needs fixing. Nothing was changed.'); e.details = nm.errors.slice(0, 25); throw e; }
  S.items = nm.items; S.catVer++;
  addLog({ type: 'admin', text: `Loaded ${S.items.length} shop items (${S.items.reduce((a, i) => a + i.stock, 0)} units in stock)` });
  save(); broadcast();
  return { count: S.items.length, units: S.items.reduce((a, i) => a + i.stock, 0) };
}
function itemStock(id, delta) {
  const it = itemById(Number(id)); if (!it) throw fail('Unknown item.', 404);
  delta = Math.round(Number(delta));
  if (!delta || Math.abs(delta) > 1e5) throw fail('Enter a non-zero whole number.');
  const sold = soldOf(it.id);
  if (it.stock + delta < sold) throw fail(`${sold} already sold, so stock cannot go below ${sold}.`);
  it.stock += delta; S.catVer++;
  addLog({ type: 'stock', text: `Stock of ${it.name} ${delta > 0 ? 'raised' : 'lowered'} by ${Math.abs(delta)} (now ${it.stock - sold} left)` });
  save(); broadcast();
}

/* ---------- money: base JC + quiz points x multiplier + organiser adjustments - spent ---------- */
const effMarks = (t, qid, a) => { const m = (S.quiz.manual[t.name] || {})[qid]; return m !== undefined ? m : a.marks; };
function quizPoints(t) {
  if (!t.quiz) return 0;
  let s = 0;
  for (const [qid, a] of Object.entries(t.quiz.answers)) s += effMarks(t, qid, a);
  return round2(Math.max(0, s));
}
const quizJc = t => Math.round(quizPoints(t) * S.settings.jcPerPoint);
function balanceOf(name) {
  const t = teamByName(name);
  return S.settings.baseJc + (t ? quizJc(t) : 0) + (S.adj[name] || 0) - spent(name);
}
const lastAct = new Map();
const throttle = team => { if (Date.now() - (lastAct.get(team.token) || 0) < 250) throw fail('Slow down a little.', 429); };
const mark = team => lastAct.set(team.token, Date.now());

/* ---------- team login (closed list: the organiser creates the teams) ---------- */
const pinTries = new Map();
function login(nameIn, pinIn) {
  const name = cleanName(nameIn), key = slug(name);
  if (!key) throw fail('Enter your team name.');
  const a = pinTries.get(key) || { n: 0, until: 0 };
  if (Date.now() < a.until) throw fail('Too many wrong tries. Wait half a minute and try again.', 429);
  const t = S.teams[key];
  if (!t || String(pinIn || '').trim() !== t.pin) {
    a.n++; if (a.n >= 5) { a.n = 0; a.until = Date.now() + 30000; }
    pinTries.set(key, a);
    throw fail('Team name or PIN not recognised. Check both, or ask an organiser.', 401);
  }
  pinTries.delete(key);
  return { token: t.token, name: t.name };
}

/* ---------- quiz: questions, marking, delivery ---------- */
const norm = s => String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const qById = id => S.quiz.questions.find(q => q.id === id);
const quizEnd = z => z.startedAt + S.settings.quizSec * 1000;
const answeredCount = z => (z.done ? Object.values(z.answers).filter(a => a.resp != null).length : Object.keys(z.resp || {}).length);

/* Check and clean the questions an organiser loads. Returns { questions, errors }. */
function normQuestions(arr) {
  const errors = [], out = [], ids = new Set();
  if (!Array.isArray(arr)) return { questions: [], errors: ['The file must be a list of questions: [ {...}, {...} ].'] };
  if (arr.length > 300) return { questions: [], errors: ['At most 300 questions.'] };
  arr.forEach((raw, i) => {
    const P = `Question ${i + 1}: `, e = m => errors.push(P + m);
    if (!raw || typeof raw !== 'object') return e('is not an object.');
    const q = {
      id: String(raw.id || 'q' + (i + 1)).trim().slice(0, 30),
      type: String(raw.type || 'mcq').toLowerCase(),
      text: String(raw.text || '').trim().slice(0, 1500),
      marks: raw.marks === undefined ? 1 : Number(raw.marks),
      negative: raw.negative === undefined ? 0 : Number(raw.negative),
    };
    if (ids.has(q.id)) e(`id "${q.id}" is used twice.`); ids.add(q.id);
    if (!q.text) e('has no "text".');
    if (!['mcq', 'multi', 'numeric', 'text'].includes(q.type)) return e('"type" must be mcq, multi, numeric or text.');
    if (!(q.marks > 0 && q.marks <= 1000)) e('"marks" must be a number above 0.');
    if (!(q.negative >= 0 && q.negative <= 1000)) e('"negative" must be 0 or more (it is taken off for a wrong answer).');
    if (q.type === 'mcq' || q.type === 'multi') {
      if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 8) return e('needs 2 to 8 "options".');
      q.options = raw.options.map(o => String(o).slice(0, 300));
      if (q.type === 'mcq') {
        q.answer = Number(raw.answer);
        if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.options.length) e('"answer" must be the number of the right option, counting from 0.');
      } else {
        q.answer = Array.isArray(raw.answer) ? [...new Set(raw.answer.map(Number))] : [];
        if (!q.answer.length || q.answer.some(n => !Number.isInteger(n) || n < 0 || n >= q.options.length)) e('"answer" must be a list of right option numbers, counting from 0.');
        q.partial = raw.partial !== false;
      }
    } else if (q.type === 'numeric') {
      q.answer = Number(raw.answer);
      if (!Number.isFinite(q.answer)) e('"answer" must be a number.');
      q.tolerance = raw.tolerance === undefined ? 0 : Number(raw.tolerance);
      if (!(q.tolerance >= 0)) e('"tolerance" must be 0 or more.');
      q.partial = [];
      for (const pt of (raw.partial || [])) {
        const w = Number(pt && pt.within), f = Number(pt && pt.fraction);
        if (!(w > q.tolerance) || !(f > 0 && f < 1)) { e('each "partial" step needs "within" (bigger than tolerance) and "fraction" (between 0 and 1).'); break; }
        q.partial.push({ within: w, fraction: f });
      }
      q.partial.sort((x, y) => x.within - y.within);
    } else {
      q.answer = (Array.isArray(raw.answer) ? raw.answer : raw.answer ? [raw.answer] : []).map(s => String(s)).filter(s => norm(s));
      q.keywords = [];
      for (const k of (raw.keywords || [])) {
        const words = (k && Array.isArray(k.words) ? k.words : []).map(norm).filter(Boolean), m = Number(k && k.marks);
        if (!words.length || !(m > 0)) { e('each keyword group needs "words" (a list) and "marks" above 0.'); break; }
        q.keywords.push({ words, marks: m });
      }
      if (!q.answer.length && !q.keywords.length) e('needs "answer" (accepted answers) or "keywords" (partial marks).');
    }
    out.push(q);
  });
  if (!arr.length) errors.push('The list is empty.');
  return { questions: out, errors };
}

/* What a team is told about the marking of one question. */
function schemeText(q) {
  const neg = q.negative ? ` A wrong answer costs ${q.negative}.` : '';
  if (q.type === 'mcq') return `${q.marks} mark${q.marks === 1 ? '' : 's'}.${neg} Skipping scores 0.`;
  if (q.type === 'multi') {
    const k = q.answer.length;
    if (!q.partial) return `${q.marks} marks, only if you tick exactly the right options.${neg}`;
    const pen = q.negative || round2(q.marks / k);
    return `${q.marks} marks shared across the right options. Each wrong tick removes ${pen}. Never below 0.`;
  }
  if (q.type === 'numeric') {
    const t = q.tolerance ? ` (within ±${q.tolerance})` : '';
    const p = q.partial.length ? ' Close answers earn part marks.' : '';
    return `${q.marks} marks for the right number${t}.${p}${neg}`;
  }
  return `${q.marks} marks for the right answer. Part marks for key points.${neg}`;
}

/* Mark one answer. resp is in the question's original option numbering. */
function grade(q, resp) {
  const max = q.marks;
  if (resp == null || resp === '' || (Array.isArray(resp) && !resp.length)) return { marks: 0, note: 'skipped' };
  let m = 0, note = '';
  if (q.type === 'mcq') {
    if (resp === q.answer) { m = max; note = 'correct'; } else { m = -q.negative; note = 'wrong'; }
  } else if (q.type === 'multi') {
    const sel = [...new Set(resp)], c = sel.filter(i => q.answer.includes(i)).length, w = sel.length - c;
    if (!q.partial) {
      if (c === q.answer.length && !w) { m = max; note = 'correct'; } else { m = -q.negative; note = 'wrong'; }
    } else {
      const pen = q.negative || max / q.answer.length;
      m = Math.max(0, max * c / q.answer.length - w * pen);
      note = c === q.answer.length && !w ? 'correct' : c ? 'partial' : 'wrong';
    }
  } else if (q.type === 'numeric') {
    const v = parseFloat(String(resp).replace(/,/g, '.').trim());
    if (!Number.isFinite(v)) return { marks: 0, note: 'not a number' };
    const d = Math.abs(v - q.answer);
    if (d <= q.tolerance + 1e-9) { m = max; note = 'correct'; }
    else {
      const step = q.partial.find(s => d <= s.within + 1e-9);
      if (step) { m = max * step.fraction; note = 'partial'; } else { m = -q.negative; note = 'wrong'; }
    }
  } else {
    const r = norm(resp);
    if (q.answer.some(a => norm(a) === r)) { m = max; note = 'correct'; }
    else {
      const padded = ` ${r} `;
      for (const k of q.keywords) if (k.words.some(w => padded.includes(` ${w} `))) m += k.marks;
      m = Math.min(max, m);
      if (m > 0) note = m >= max ? 'correct' : 'partial'; else { m = -q.negative; note = 'wrong'; }
    }
  }
  return { marks: round2(m), note };
}

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function quizStart(t) {
  if (S.stage !== 'quiz') throw fail('The quiz is not running.');
  if (S.quiz.status !== 'open') throw fail(S.quiz.status === 'closed' ? 'The quiz has closed.' : 'The quiz has not opened yet.');
  if (t.quiz) return;
  const qs = S.quiz.questions;
  if (!qs.length) throw fail('No questions are loaded.');
  let order = shuffle(qs.map(q => q.id));
  const n = S.settings.quizCount;
  if (n > 0 && n < order.length) order = order.slice(0, n);
  const perm = {};
  for (const id of order) { const q = qById(id); if (q.options) perm[id] = shuffle(q.options.map((_, i) => i)); }
  /* One clock for the whole paper, started by the team's own Start button. Answers are saved as the team goes
     (resp) and marked when the paper ends (submit, time up, or the organiser closing the quiz). */
  t.quiz = { order, perm, startedAt: Date.now(), resp: {}, answers: {}, done: false };
  addLog({ type: 'quiz', team: t.name, text: `${t.name} started the quiz (${order.length} questions)` });
  save(); broadcast();
}
/* Mark every question of one team's paper and close it. Called once per team. */
function quizFinish(t, why) {
  const z = t.quiz; if (!z || z.done) return;
  for (const id of z.order) {
    const r = z.resp[id], g = grade(qById(id), r === undefined ? null : r);
    z.answers[id] = { resp: r === undefined ? null : r, marks: g.marks, note: g.note, t: (z.at && z.at[id]) || Date.now() };
  }
  z.done = true; z.doneAt = Date.now(); if (why) z[why] = true;
  addLog({ type: 'quiz', team: t.name, text: `${t.name} ${why === 'timeUp' ? 'ran out of time' : why === 'cutOff' ? 'was stopped by the organiser' : 'submitted the quiz'}` });
}
/* Save (or clear) the answer to one question. Free to change until the team submits or time runs out. */
function quizSave(t, qid, resp) {
  const z = t.quiz;
  if (!z || z.done) throw fail('You have no open quiz.', 409);
  if (S.stage !== 'quiz' || S.quiz.status !== 'open') throw fail('The quiz is closed.', 409);
  if (Date.now() > quizEnd(z) + GRACE * 1000) { quizFinish(t, 'timeUp'); save(); broadcast(); throw fail('Time is up. Your answers were submitted.', 409); }
  qid = String(qid);
  const q = z.order.includes(qid) && qById(qid); if (!q) throw fail('Unknown question.', 400);
  let r = null;
  if (resp != null && resp !== '') {
    if (q.type === 'mcq') {
      const d = Number(resp);
      if (!Number.isInteger(d) || d < 0 || d >= z.perm[qid].length) throw fail('Invalid answer.');
      r = z.perm[qid][d];
    } else if (q.type === 'multi') {
      if (!Array.isArray(resp)) throw fail('Invalid answer.');
      const ds = [...new Set(resp.map(Number))];
      if (ds.some(d => !Number.isInteger(d) || d < 0 || d >= z.perm[qid].length)) throw fail('Invalid answer.');
      r = ds.length ? ds.map(d => z.perm[qid][d]) : null;
    } else r = String(resp).slice(0, 200).trim() || null;
  }
  z.at = z.at || {};
  if (r === null) delete z.resp[qid]; else { z.resp[qid] = r; z.at[qid] = Date.now(); }
  save(); broadcast(true);
}
function quizSubmit(t) {
  const z = t.quiz;
  if (!z) throw fail('You have not started the quiz.', 409);
  if (z.done) return;
  const late = Date.now() > quizEnd(z) + GRACE * 1000;
  quizFinish(t, late ? 'timeUp' : null);
  save(); broadcast();
}
function quizTick() {
  if (S.stage !== 'quiz' || S.quiz.status !== 'open') return;
  const now = Date.now(); let ch = false;
  for (const t of Object.values(S.teams)) {
    const z = t.quiz; if (!z || z.done) continue;
    if (now > quizEnd(z) + GRACE * 1000) { quizFinish(t, 'timeUp'); ch = true; }
  }
  if (ch) { save(); broadcast(); }
}
/* The small status every team gets on the live stream. Never contains marks or scores. */
function quizView(t) {
  const Q = S.quiz, v = { status: Q.status, count: Q.questions.length, totalSec: S.settings.quizSec };
  const z = t.quiz;
  if (!z) { v.state = 'new'; v.total = S.settings.quizCount > 0 ? Math.min(S.settings.quizCount, Q.questions.length) : Q.questions.length; }
  else if (z.done) { v.state = 'done'; v.total = z.order.length; v.answered = answeredCount(z); }
  else { v.state = 'running'; v.total = z.order.length; v.answered = answeredCount(z); v.endsAt = quizEnd(z); }
  return v;
}
/* The paper itself, sent once when a team starts or comes back. Right answers never leave the server. */
function quizPaper(t) {
  const z = t.quiz;
  if (!z || z.done) throw fail('You have no open quiz.', 409);
  const questions = z.order.map(id => {
    const q = qById(id), o = { id: q.id, type: q.type, text: q.text, marks: q.marks, scheme: schemeText(q) };
    if (q.options) o.options = z.perm[id].map(i => q.options[i]);
    return o;
  });
  const saved = {};
  for (const [id, r] of Object.entries(z.resp)) {
    const q = qById(id);
    if (q.type === 'mcq') saved[id] = z.perm[id].indexOf(r);
    else if (q.type === 'multi') saved[id] = r.map(i => z.perm[id].indexOf(i)).sort((x, y) => x - y);
    else saved[id] = r;
  }
  return { endsAt: quizEnd(z), totalSec: S.settings.quizSec, questions, saved, now: Date.now() };
}

/* organiser: quiz control */
function quizLoad(arr) {
  if (S.quiz.status === 'open') throw fail('Close the quiz before loading new questions.');
  if (Object.values(S.teams).some(t => t.quiz)) throw fail('Some teams have already taken the quiz. Reset everything first to load a new question set.');
  const { questions, errors } = normQuestions(arr);
  if (errors.length) { const e = fail('The questions need fixing.'); e.details = errors.slice(0, 25); throw e; }
  S.quiz.questions = questions; S.quiz.status = 'idle'; S.quiz.manual = {};
  addLog({ type: 'admin', text: `Loaded ${questions.length} quiz questions` }); save(); broadcast();
  return { count: questions.length, marks: round2(questions.reduce((s, q) => s + q.marks, 0)) };
}
function quizStatus(st) {
  beforeBuying();
  if (st === 'open') {
    if (S.stage !== 'quiz') throw fail('Switch to the Quiz stage first.');
    if (!S.quiz.questions.length) throw fail('Load the questions first.');
    S.quiz.status = 'open';
  } else if (st === 'closed') {
    if (S.quiz.status !== 'open') throw fail('The quiz is not open.');
    for (const t of Object.values(S.teams)) if (t.quiz && !t.quiz.done) quizFinish(t, 'cutOff');
    S.quiz.status = 'closed';
  } else throw fail('Unknown quiz action.');
  addLog({ type: 'admin', text: `Quiz ${st}` }); save(); broadcast();
}
function quizMark(name, qid, marks) {
  beforeBuying();
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  const q = qById(qid), a = t.quiz && t.quiz.answers[qid];
  if (!q || !a) throw fail('That team has no answer recorded for this question.');
  const m = S.quiz.manual[t.name] = S.quiz.manual[t.name] || {};
  if (marks === null || marks === undefined || marks === '') delete m[qid];
  else {
    const v = Number(marks);
    if (!Number.isFinite(v) || v < -q.marks || v > q.marks) throw fail(`Marks must be between -${q.marks} and ${q.marks}.`);
    m[qid] = round2(v);
  }
  addLog({ type: 'admin', team: t.name, text: `Marks for ${t.name} on ${qid}: ${m[qid] === undefined ? 'back to automatic' : m[qid]}` });
  save(); broadcast();
}
function quizResetTeam(name) {
  beforeBuying();
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  t.quiz = null; delete S.quiz.manual[t.name];
  addLog({ type: 'admin', team: t.name, text: `Quiz attempt of ${t.name} cleared` }); save(); broadcast();
}
function quizStats() {
  return S.quiz.questions.map(q => {
    let n = 0, full = 0, skip = 0, sum = 0;
    for (const t of Object.values(S.teams)) {
      const a = t.quiz && t.quiz.answers[q.id]; if (!a) continue;
      n++; const m = effMarks(t, q.id, a); sum += m;
      if (m >= q.marks - 1e-9) full++;
      if (a.resp == null) skip++;
    }
    return { id: q.id, n, full, skip, avg: n ? round2(sum / n) : 0 };
  });
}
function quizReview(name) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  const z = t.quiz, man = S.quiz.manual[t.name] || {};
  const rows = (z ? z.order : []).map(id => {
    const q = qById(id), a = z.answers[id], live = !a && z.resp[id] !== undefined;
    return { id, type: q.type, text: q.text, options: q.options, answer: q.answer, max: q.marks, scheme: schemeText(q),
      answered: !!a || live, resp: a ? a.resp : live ? z.resp[id] : null, auto: a ? a.marks : null, note: a ? a.note : live ? 'not marked yet (team still writing)' : 'not answered yet', manual: man[id] };
  });
  return { team: t.name, tag: tag(t), started: !!z, points: quizPoints(t), jc: quizJc(t), rows };
}


/* ---------- teams and stages (organiser) ---------- */
function importTeams(text) {
  const added = [], skipped = [];
  const lines = String(text || '').split(/\r?\n/);
  lines.forEach((line, i) => {
    const raw = line.split(/[,\t;]/)[0];
    const name = cleanName(raw.replace(/^["']|["']$/g, ''));
    if (!name) return;
    if (i === 0 && /^team( name)?$/i.test(name)) return;
    const key = slug(name);
    if (name.length < 2 || !key || !NAME_RE.test(name)) return skipped.push({ line: i + 1, name, reason: 'not a valid team name' });
    if (S.teams[key]) return skipped.push({ line: i + 1, name, reason: 'already on the list' });
    if (Object.keys(S.teams).length >= 500) return skipped.push({ line: i + 1, name, reason: 'list is full (500 teams)' });
    S.teams[key] = { no: S.nextNo++, name, token: crypto.randomBytes(16).toString('hex'), pin: String(crypto.randomInt(1000, 10000)),
      cleared: false, quiz: null, t: Date.now() };
    added.push(name);
  });
  if (added.length) { addLog({ type: 'admin', text: `Imported ${added.length} teams` }); save(); broadcast(); }
  return { added: added.length, skipped };
}
/* Design round: the evaluator approves a team's plan, the organiser ticks "can buy", and that team may buy before the shop opens for everyone. */
function setCleared(name, on) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  t.cleared = !!on;
  addLog({ type: 'admin', team: t.name, text: `${t.name} ${on ? 'may buy during the design round' : 'no longer cleared to buy early'}` }); save(); broadcast();
}
function setStage(stage) {
  if (!['quiz', 'design', 'shop', 'closed'].includes(stage)) throw fail('Unknown stage.');
  if (stage === S.stage) return;
  if (S.quiz.status === 'open' && stage !== 'quiz') throw fail('Close the quiz first.');
  if (stage === 'quiz' && S.buys.length) throw fail('Purchases have been made, so you cannot go back to the quiz.');
  if (stage === 'shop' && !S.items.length) throw fail('Load the shop list first (Stock tab).');
  S.stage = stage;
  addLog({ type: 'admin', text: `Stage: ${stage}` }); save(); broadcast();
}
function setPaused(on) {
  S.paused = !!on;
  addLog({ type: 'admin', text: S.paused ? 'Shop paused' : 'Shop resumed' }); save(); broadcast();
}
function setSettings(b) {
  beforeBuying();
  const n = (v, lo, hi, what) => { v = Number(v); if (!Number.isFinite(v) || v < lo || v > hi) throw fail(`${what} must be between ${lo} and ${hi}.`); return v; };
  const s = S.settings;
  if (S.quiz.status === 'open' && ((b.quizSec !== undefined && Math.round(Number(b.quizSec)) !== s.quizSec) || (b.quizCount !== undefined && Math.round(Number(b.quizCount)) !== s.quizCount)))
    throw fail('The quiz is open. Close it before changing the quiz time or the number of questions.');
  if (b.baseJc !== undefined) s.baseJc = Math.round(n(b.baseJc, 0, 1e6, 'Base JC'));
  if (b.jcPerPoint !== undefined) s.jcPerPoint = round2(n(b.jcPerPoint, 0, 10000, 'JC per quiz point'));
  if (b.quizCount !== undefined) s.quizCount = Math.round(n(b.quizCount, 0, 300, 'Questions per team'));
  if (b.quizSec !== undefined) s.quizSec = Math.round(n(b.quizSec, 30, 14400, 'Quiz time (seconds)'));
  addLog({ type: 'admin', text: `Settings: base ${s.baseJc} JC, ${s.jcPerPoint} JC per quiz point, ${s.quizCount || 'all'} questions, ${Math.round(s.quizSec / 6) / 10} min for the whole quiz` });
  save(); broadcast();
}

/* ---------- shop: team action ---------- */
function buyBlock(t) {
  if (S.stage === 'quiz') return 'The shop is not open yet.';
  if (S.stage === 'closed') return 'The shop is closed.';
  if (S.paused) return 'The shop is paused by the organiser.';
  if (S.stage === 'design' && !t.cleared) return 'Buying opens when the organiser opens the shop or approves your plan.';
  return '';
}
/* One purchase is one synchronous step: check, then record. Nothing else can run in between, so two teams can never take the last unit. */
function buy(team, itemIn, nIn) {
  const id = Number(itemIn), n = nIn === undefined ? 1 : Number(nIn);
  const why = buyBlock(team); if (why) throw fail(why, 409);
  throttle(team);
  const it = itemById(id); if (!it) throw fail('That item is not in the shop.', 404);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PER_BUY) throw fail(`Buy between 1 and ${MAX_PER_BUY} at a time.`);
  const left = leftOf(it);
  if (left <= 0) throw fail(`${it.name} is sold out.`, 409);
  if (n > left) throw fail(`Only ${left} of ${it.name} left.`, 409);
  if (it.limit) { const own = ownedUnits(team.name, id); if (own + n > it.limit) throw fail(`Limit of ${it.limit} per team for ${it.name}. You already have ${own}.`, 409); }
  const total = it.price * n, bal = balanceOf(team.name);
  if (total > bal) throw fail(`Not enough JC. You have ${bal} JC and this costs ${total} JC.`, 409);
  mark(team);
  S.buys.push({ id: S.nextBuy++, item: id, team: team.name, n, unit: it.price, total, t: Date.now() });
  addLog({ type: 'buy', team: team.name, tag: tag(team), item: id, name: it.name, n, amt: total });
  save(); broadcast();
  return { left: left - n };
}
function refund(buyId) {
  const k = S.buys.findIndex(b => b.id === Number(buyId)); if (k < 0) throw fail('Unknown purchase.', 404);
  const b = S.buys[k], it = itemById(b.item);
  if (S.handed[b.team]) throw fail('This team is marked as handed over. Undo that first.');
  S.buys.splice(k, 1);
  addLog({ type: 'refund', team: b.team, item: b.item, name: it ? it.name : '?', n: b.n, amt: b.total });
  save(); broadcast();
}
/* Reset clears teams, scores and purchases. The loaded questions, the shop list and the settings are kept. */
function resetAll() {
  const keep = { settings: S.settings, questions: S.quiz.questions, items: S.items, ver: S.catVer };
  S = fresh(); S.settings = keep.settings; S.quiz.questions = keep.questions; S.items = keep.items; S.catVer = keep.ver + 1;
  lastAct.clear(); saveNow(); broadcast();
}

/* clock: only the quiz has one */
setInterval(quizTick, 500);

/* ---------- snapshots and live streams ---------- */
const pubState = () => ({ stage: S.stage, paused: S.paused, notice: S.notice });
function meOf(t) {
  const kit = S.buys.filter(b => b.team === t.name).map(b => ({ id: b.id, item: b.item, n: b.n, unit: b.unit, total: b.total, t: b.t }));
  const own = {}; for (const b of kit) own[b.item] = (own[b.item] || 0) + b.n;
  const sp = spent(t.name), why = buyBlock(t);
  return { name: t.name, no: t.no, tag: tag(t), pin: t.pin, cleared: !!t.cleared, spent: sp, balance: balanceOf(t.name), adj: S.adj[t.name] || 0,
    canBuy: !why, why, own, kit, quiz: quizView(t) };
}
const sharedBase = () => JSON.stringify({ now: Date.now(), state: pubState(), left: leftMap(), ver: S.catVer });
const teamPayload = (t, base) => '{"me":' + JSON.stringify(meOf(t)) + ',' + base.slice(1);
const catalog = () => ({ ver: S.catVer, items: S.items.map(i => ({ id: i.id, cat: i.cat, name: i.name, qty: i.qty, price: i.price, stock: i.stock, limit: i.limit })) });
function orgSnap() {
  const Q = S.quiz, all = Object.values(S.teams), left = leftMap();
  const units = {}; for (const b of S.buys) units[b.team] = (units[b.team] || 0) + b.n;
  return {
    now: Date.now(), state: pubState(), settings: S.settings,
    quiz: { status: Q.status, count: Q.questions.length, totalSec: S.settings.quizSec,
      started: all.filter(t => t.quiz).length, done: all.filter(t => t.quiz && t.quiz.done).length },
    teams: all.map(x => {
      const z = x.quiz;
      return {
        name: x.name, no: x.no, tag: tag(x), pin: x.pin, cleared: !!x.cleared,
        qstate: !z ? 'new' : z.done ? 'done' : 'running', qdone: z ? answeredCount(z) : 0, qtotal: z ? z.order.length : 0, qend: z && !z.done ? quizEnd(z) : 0,
        points: quizPoints(x), quizJc: quizJc(x), adj: S.adj[x.name] || 0,
        spent: spent(x.name), balance: balanceOf(x.name), units: units[x.name] || 0, handed: S.handed[x.name] || 0,
      };
    }),
    items: S.items.map(i => ({ id: i.id, cat: i.cat, name: i.name, qty: i.qty, price: i.price, stock: i.stock, limit: i.limit, left: left[i.id], sold: i.stock - left[i.id] })),
    buys: S.buys, log: S.log.slice(-250),
  };
}
const clients = new Set();
let pending = false, needTeams = false;
/* broadcast(true) refreshes only the organiser console (used for quiz answer saves, which teams do not need to hear about) */
function broadcast(orgOnly) {
  if (!orgOnly) needTeams = true;
  if (pending) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    const sendTeams = needTeams; needTeams = false;
    let base = null, orgStr = null;
    for (const c of clients) {
      try {
        if (c.kind !== 'org' && !sendTeams) continue;
        let data;
        if (c.kind === 'org') { orgStr = orgStr || JSON.stringify(orgSnap()); data = orgStr; }
        else {
          const t = teamByToken(c.token);
          if (!t) continue;
          base = base || sharedBase();
          data = teamPayload(t, base);
        }
        c.res.write(`data: ${data}\n\n`);
      } catch (e) { clients.delete(c); }
    }
  }, 60);
}
setInterval(() => { for (const c of clients) { try { c.res.write(': ping\n\n'); } catch (e) { clients.delete(c); } } }, 20000);

function openStream(req, res, kind, token) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const c = { res, kind, token };
  clients.add(c);
  req.on('close', () => clients.delete(c));
  const t = teamByToken(token);
  const data = kind === 'org' ? JSON.stringify(orgSnap()) : teamPayload(t, sharedBase());
  res.write(`retry: 2000\n\ndata: ${data}\n\n`);
}

/* ---------- organiser: other actions ---------- */
function orgNotice(text) {
  text = String(text || '').trim().slice(0, 200);
  S.notice = text ? { id: Date.now(), text } : null;
  if (text) addLog({ type: 'admin', text: 'Announcement: ' + text });
  save(); broadcast();
}
function orgAdjust(name, delta, note) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  delta = Math.round(Number(delta));
  if (!delta || Math.abs(delta) > 1e6) throw fail('Enter a non-zero whole number of JC.');
  S.adj[t.name] = (S.adj[t.name] || 0) + delta;
  addLog({ type: 'admin', team: t.name, text: `${delta > 0 ? 'Added' : 'Removed'} ${Math.abs(delta)} JC ${delta > 0 ? 'to' : 'from'} ${t.name}${note ? ' (' + String(note).slice(0, 80) + ')' : ''}` });
  save(); broadcast();
}
function orgKick(name) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  if (S.buys.some(b => b.team === t.name)) throw fail('This team has purchases. Refund them first (Sales tab), then remove the team.');
  delete S.teams[slug(t.name)]; delete S.adj[t.name]; delete S.handed[t.name]; delete S.quiz.manual[t.name];
  for (const c of [...clients]) if (c.token === t.token) { try { c.res.end(); } catch (e) { /* gone */ } clients.delete(c); }
  addLog({ type: 'admin', text: `Removed team ${t.name}` }); save(); broadcast();
}
function orgHandover(name, done) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  if (done) S.handed[t.name] = Date.now(); else delete S.handed[t.name];
  addLog({ type: 'admin', team: t.name, text: `Components ${done ? 'handed over to' : 'handover undone for'} ${t.name}` }); save(); broadcast();
}

/* ---------- organiser key (with attempt limit) ---------- */
const attempts = new Map();
function clientIp(req) {
  if (TRUST_PROXY) { const f = req.headers['x-forwarded-for']; if (f) return String(f).split(',')[0].trim(); }
  return req.socket.remoteAddress || 'x';
}
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
function orgAuth(req) {
  const ip = clientIp(req), a = attempts.get(ip) || { n: 0, until: 0 };
  if (Date.now() < a.until) throw fail('Too many wrong keys. Try again in a little while.', 429);
  const key = req.headers['x-organiser-key'] || '';
  if (crypto.timingSafeEqual(sha(key), sha(ORG_KEY))) { attempts.delete(ip); return; }
  a.n++; if (a.n >= 5) { a.n = 0; a.until = Date.now() + 30000; }
  attempts.set(ip, a);
  throw fail('Wrong key.', 401);
}

/* ---------- http ---------- */
function body(req, limit) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > limit) { reject(fail('Request too large.', 413)); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(fail('Bad request.')); } });
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const PAGES = { '/': 'index.html', '/organiser': 'organiser.html' };
const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveFile(res, file, type, cache) {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'Not found.' });
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
    res.end(buf);
  });
}

/* CSV: quote every text cell, and stop spreadsheets from running a cell that starts with = + - @ */
const q = v => '"' + String(v).replace(/^[=+\-@]/, "'$&").replace(/"/g, '""') + '"';
const teamsSorted = () => Object.values(S.teams).sort((a, b) => a.no - b.no);
/* What a team must be handed: one line per item with the total pieces. */
function ownedBy(name) {
  const per = new Map();
  for (const b of S.buys) if (b.team === name) per.set(b.item, (per.get(b.item) || 0) + b.n);
  return [...per.entries()].map(([id, n]) => { const it = itemById(id); return it ? { name: it.name, packs: n, pieces: n * it.qty } : null; }).filter(Boolean);
}
const ownedText = name => ownedBy(name).map(o => `${o.name} x${o.pieces}`).join('; ');
function csv() {
  const rows = teamsSorted().map(t => [q(tag(t)), q(t.name), quizPoints(t), quizJc(t), S.settings.baseJc, S.adj[t.name] || 0, spent(t.name), balanceOf(t.name),
    q(ownedText(t.name)), S.handed[t.name] ? 'yes' : 'no'].join(','));
  return ['team_no,team,quiz_points,quiz_jc,base_jc,adjustment_jc,spent_jc,balance_left_jc,components_bought,handed_over'].concat(rows).join('\n');
}
function teamsCsv() {
  return ['team_no,team,pin,cleared_to_buy_early'].concat(teamsSorted().map(t => [t.no, q(t.name), q(t.pin), t.cleared ? 'yes' : 'no'].join(','))).join('\n');
}
function quizCsv() {
  const qs = S.quiz.questions;
  const head = ['team', 'team_no'].concat(qs.map(x => x.id), ['quiz_points', 'quiz_jc']).join(',');
  const rows = teamsSorted().map(t => {
    const cells = qs.map(x => { const a = t.quiz && t.quiz.answers[x.id]; return a ? effMarks(t, x.id, a) : ''; });
    return [q(t.name), q(tag(t))].concat(cells, [quizPoints(t), quizJc(t)]).join(',');
  });
  return [head].concat(rows).join('\n');
}
function salesCsv() {
  const rows = S.buys.map(b => { const it = itemById(b.item), t = teamByName(b.team);
    return [new Date(b.t).toISOString(), q(t ? tag(t) : ''), q(b.team), q(it ? it.name : '?'), b.n, b.unit, b.total].join(','); });
  return ['time,team_no,team,item,packs,price_each_jc,total_jc'].concat(rows).join('\n');
}
function stockCsv() {
  const left = leftMap();
  return ['category,name,pieces_per_pack,price_jc,stock,sold,left,limit_per_team'].concat(S.items.map(i =>
    [q(i.cat), q(i.name), i.qty, i.price, i.stock, i.stock - left[i.id], left[i.id], i.limit || ''].join(','))).join('\n');
}

/* first run: load quiz.json and items.json if nothing has been loaded in the console yet */
if (!S.quiz.questions.length) {
  try {
    const r = normQuestions(JSON.parse(fs.readFileSync(env('QUIZ_FILE', path.join(__dirname, 'quiz.json')), 'utf8')));
    if (r.errors.length) console.error('quiz.json needs fixing:\n  ' + r.errors.join('\n  '));
    else S.quiz.questions = r.questions;
  } catch (e) { /* no quiz.json */ }
}
if (!S.items.length) {
  try {
    const rd = readItemList(fs.readFileSync(ITEMS_FILE, 'utf8')), nm = rd.errors.length ? { items: [], errors: rd.errors } : normItems(rd.raw);
    if (nm.errors.length) console.error('items.json needs fixing:\n  ' + nm.errors.join('\n  '));
    else S.items = nm.items;
  } catch (e) { /* no items.json */ }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true, stage: S.stage, teams: Object.keys(S.teams).length, items: S.items.length });
    if (req.method === 'GET' && PAGES[p]) return serveFile(res, path.join(__dirname, 'public', PAGES[p]), 'text/html; charset=utf-8', 'no-store');
    if (req.method === 'GET' && /^\/assets\/[a-z0-9][a-z0-9._-]*$/.test(p)) {
      const type = MIME[path.extname(p)];
      if (!type) throw fail('Not found.', 404);
      return serveFile(res, path.join(__dirname, 'public', 'assets', p.slice(8)), type, 'no-cache');
    }
    if (req.method === 'GET' && p === '/api/config') return send(res, 200, { event: EVENT_NAME, maxPerBuy: MAX_PER_BUY });
    if (req.method === 'GET' && p === '/api/catalog') return send(res, 200, catalog());

    /* team api */
    if (req.method === 'GET' && p === '/api/quiz/paper') {
      const t = teamByToken(url.searchParams.get('token'));
      if (!t) throw fail('Unknown team. Log in again.', 401);
      return send(res, 200, quizPaper(t));
    }
    if (req.method === 'POST' && p === '/api/login') { const b = await body(req, 2000); return send(res, 200, login(b.name, b.pin)); }
    if (req.method === 'GET' && p === '/api/events') {
      if (!teamByToken(url.searchParams.get('token'))) throw fail('Unknown team. Log in again.', 401);
      return openStream(req, res, 'team', url.searchParams.get('token'));
    }
    if (req.method === 'POST' && ['/api/buy', '/api/quiz/start', '/api/quiz/answer', '/api/quiz/submit'].includes(p)) {
      const b = await body(req, 4000), t = teamByToken(b.token);
      if (!t) throw fail('Unknown team. Log in again.', 401);
      let out = { ok: true };
      if (p === '/api/buy') out = Object.assign({ ok: true }, buy(t, b.item, b.n));
      else if (p === '/api/quiz/start') quizStart(t);
      else if (p === '/api/quiz/submit') quizSubmit(t);
      else quizSave(t, b.qid, b.resp);
      return send(res, 200, out);
    }

    /* organiser api (key in the X-Organiser-Key header only) */
    if (p.startsWith('/api/org/')) {
      orgAuth(req);
      if (req.method === 'GET' && p === '/api/org/ping') return send(res, 200, { ok: true });
      if (req.method === 'GET' && p === '/api/org/events') return openStream(req, res, 'org');
      if (req.method === 'GET' && p === '/api/org/quiz') return send(res, 200, { questions: S.quiz.questions, stats: quizStats(), settings: S.settings });
      if (req.method === 'GET' && p === '/api/org/quiz/team') return send(res, 200, quizReview(url.searchParams.get('name')));
      const CSVS = { '/api/org/export.csv': csv, '/api/org/sales.csv': salesCsv, '/api/org/stock.csv': stockCsv, '/api/org/teams.csv': teamsCsv, '/api/org/quiz.csv': quizCsv };
      if (req.method === 'GET' && CSVS[p]) {
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(CSVS[p]());
      }
      if (req.method === 'POST') {
        const big = ['/api/org/quiz/load', '/api/org/teams/import', '/api/org/items/load'].includes(p);
        const b = await body(req, big ? 600000 : 10000);
        let out = { ok: true };
        if (p === '/api/org/notice') orgNotice(b.text);
        else if (p === '/api/org/adjust') orgAdjust(b.name, b.delta, b.note);
        else if (p === '/api/org/kick') orgKick(b.name);
        else if (p === '/api/org/stage') setStage(b.stage);
        else if (p === '/api/org/pause') setPaused(b.on);
        else if (p === '/api/org/cleared') setCleared(b.name, b.on);
        else if (p === '/api/org/settings') setSettings(b);
        else if (p === '/api/org/teams/import') out = Object.assign({ ok: true }, importTeams(b.text));
        else if (p === '/api/org/items/load') out = Object.assign({ ok: true }, itemsLoad(b.text));
        else if (p === '/api/org/items/stock') itemStock(b.id, b.delta);
        else if (p === '/api/org/refund') refund(b.id);
        else if (p === '/api/org/quiz/load') out = Object.assign({ ok: true }, quizLoad(b.questions));
        else if (p === '/api/org/quiz/clear') { if (S.quiz.status === 'open') throw fail('Close the quiz first.'); if (Object.values(S.teams).some(t => t.quiz)) throw fail('Teams have already taken the quiz.'); S.quiz.questions = []; S.quiz.status = 'idle'; save(); broadcast(); }
        else if (p === '/api/org/quiz/status') quizStatus(b.status);
        else if (p === '/api/org/quiz/mark') quizMark(b.name, b.qid, b.marks);
        else if (p === '/api/org/quiz/reset-team') quizResetTeam(b.name);
        else if (p === '/api/org/handover') orgHandover(b.name, !!b.done);
        else if (p === '/api/org/reset') { if (b.confirm !== 'RESET') throw fail('Type RESET to confirm.'); resetAll(); }
        else throw fail('Not found.', 404);
        return send(res, 200, out);
      }
    }
    throw fail('Not found.', 404);
  } catch (e) {
    if (!res.headersSent) { const o = { error: e.status ? e.message : 'Server error.' }; if (e.details) o.details = e.details; send(res, e.status || 500, o); }
    if (!e.status) console.error(e);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`${EVENT_NAME} server on port ${PORT}`);
  console.log(`  Teams:     http://localhost:${PORT}/`);
  console.log(`  Organiser: http://localhost:${PORT}/organiser`);
  console.log(`  ${S.quiz.questions.length} quiz questions, ${Object.keys(S.teams).length} teams, ${S.items.length} shop items (${S.items.reduce((a, i) => a + i.stock, 0)} units in stock)`);
  console.log(`  Base ${S.settings.baseJc} JC per team + ${S.settings.jcPerPoint} JC per quiz point`);
  if (ORG_KEY === 'JCkPwM') console.log('  WARNING: using the default organiser key. Set ORGANISER_KEY before a real event.');
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { saveNow(); process.exit(0); });
process.on('uncaughtException', e => console.error('Unexpected error:', e));
process.on('unhandledRejection', e => console.error('Unexpected rejection:', e));
