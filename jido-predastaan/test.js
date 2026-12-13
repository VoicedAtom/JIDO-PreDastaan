'use strict';
/* End-to-end check of the whole flow. Run: npm test  (starts its own server on a spare port) */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const PORT = 3900 + Math.floor(Math.random() * 90);
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jido-'));
const w = (f, o) => { const p = path.join(DIR, f); fs.writeFileSync(p, JSON.stringify(o)); return p; };
/* two starter rows, to prove the server loads items.json on first run; the real test list is loaded through the console below */
const ITEMS_FILE = w('items.json', [{ category: 'Starter', name: 'Starter part', price: 3, stock: 1 }, ['Starter', 'Row-style part', 1, 2, 4]]);
const QUIZ_FILE = w('quiz.json', [
  { id: 'm1', type: 'mcq', text: 'Which drives a motor both ways?', options: ['Zener diode', 'H-bridge driver', 'LDR'], answer: 1, marks: 2, negative: 1, seconds: 5 },
  { id: 'm2', type: 'multi', text: 'Pick the distance sensors.', options: ['HC-SR04', 'VL53L0X', 'LDR', 'Buzzer'], answer: [0, 1], marks: 4, seconds: 5 },
  { id: 'n1', type: 'numeric', text: 'Amps: 12 V over 6 ohms?', answer: 2, tolerance: 0.01, marks: 3, partial: [{ within: 0.5, fraction: 0.5 }], seconds: 5 },
  { id: 't1', type: 'text', text: 'Expand PWM.', answer: ['pulse width modulation'], keywords: [{ words: ['pulse'], marks: 1 }, { words: ['width'], marks: 1 }, { words: ['modulation'], marks: 1 }], marks: 3, seconds: 5 },
]);
const KEY = 'test-key';
const B = `http://localhost:${PORT}`;
let pass = 0, bad = 0;
const ok = (c, m) => { if (c) pass++; else { bad++; console.log('  FAIL:', m); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (p, b, h) => { const r = await fetch(B + p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}), body: JSON.stringify(b || {}) }); return { s: r.status, j: await r.json().catch(() => ({})) }; };
const org = (p, b) => post('/api/org/' + p, b, { 'x-organiser-key': KEY });
const orgGet = async p => { const r = await fetch(B + '/api/org/' + p, { headers: { 'x-organiser-key': KEY } }); return { s: r.status, t: await r.text() }; };
async function snap(token) {
  const r = await fetch(`${B}/api/events?token=${token}`); const rd = r.body.getReader(); let buf = '';
  while (!buf.includes('\n\n', buf.indexOf('data:'))) { const { value } = await rd.read(); buf += Buffer.from(value).toString(); }
  rd.cancel(); return JSON.parse(buf.slice(buf.indexOf('data:') + 5).split('\n')[0]);
}
const idxOf = (q, text) => q.options.indexOf(text);
const perfect = q => q.id === 'm1' ? idxOf(q, 'H-bridge driver') : q.id === 'm2' ? [idxOf(q, 'HC-SR04'), idxOf(q, 'VL53L0X')] : q.id === 'n1' ? '2' : 'Pulse Width Modulation';
const partial = q => q.id === 'm1' ? idxOf(q, 'Zener diode') : q.id === 'm2' ? [idxOf(q, 'HC-SR04')] : q.id === 'n1' ? '2.3' : 'pulse width';
const skipAll = () => null;
async function osnap() {
  const r = await fetch(`${B}/api/org/events`, { headers: { 'x-organiser-key': KEY } }); const rd = r.body.getReader(); let buf = '';
  while (!buf.includes('\n\n', buf.indexOf('data:'))) { const { value } = await rd.read(); buf += Buffer.from(value).toString(); }
  rd.cancel(); return JSON.parse(buf.slice(buf.indexOf('data:') + 5).split('\n')[0]);
}
const teamOf = async name => (await osnap()).teams.find(t => t.name === name);
const getPaper = async token => { const r = await fetch(`${B}/api/quiz/paper?token=${token}`); return Object.assign({ s: r.status }, await r.json()); };
/* start, save an answer to every question (each function in fns is one pass, so the last pass wins), then submit */
async function takeQuiz(token, fns, submit = true) {
  let r = await post('/api/quiz/start', { token }); if (r.s !== 200) return r;
  const paper = await getPaper(token);
  for (const fn of [].concat(fns)) for (const q of paper.questions) { r = await post('/api/quiz/answer', { token, qid: q.id, resp: fn(q) }); if (r.s !== 200) return r; }
  return submit ? post('/api/quiz/submit', { token }) : { s: 200 };
}

(async () => {
  let srv;
  const startServer = () => { srv = spawn('node', ['server.js'], { env: Object.assign({}, process.env, { PORT, DATA_DIR: DIR, ORGANISER_KEY: KEY, ITEMS_FILE, QUIZ_FILE, BASE_JC: 100, JC_PER_POINT: 10, QUIZ_SEC: 8 }), stdio: 'ignore' }); };
  const waitUp = async () => { for (let i = 0; i < 30; i++) { try { await fetch(B + '/healthz'); return; } catch (e) { await sleep(100); } } };
  startServer();
  try {
    await waitUp();
    const cfg = await (await fetch(B + '/api/config')).json();
    const cat0 = await (await fetch(B + '/api/catalog')).json();
    ok(cfg.event && cfg.maxPerBuy === 20, 'config carries the event name and the per-tap limit');
    ok(cat0.items.length === 2 && cat0.items[0].price === 3 && cat0.items[1].price === 4 && cat0.items[1].stock === 2, 'items.json is loaded on first run (objects and rows both work)');
    ok(!('slots' in cfg) && !('halls' in cfg), 'no auction settings are left in the config');

    /* ---- closed team list ---- */
    ok((await post('/api/login', { name: 'Alpha Bots', pin: '1234' })).s === 401, 'login refused before teams are imported');
    ok((await org('teams/import', { text: 'Team name\nAlpha Bots\nBeta\nGamma\nDelta\nEps\nalpha  bots\n=bad(' })).j.added === 5, 'import adds 5 teams');
    const imp = (await org('teams/import', { text: 'Beta\nZeta' })).j;
    ok(imp.added === 1 && imp.skipped.length === 1, 'duplicates skipped on re-import');
    ok((await post('/api/org/teams/import', { text: 'x' }, { 'x-organiser-key': 'nope' })).s === 401, 'wrong organiser key refused');
    const pins = {}; (await orgGet('teams.csv')).t.split('\n').slice(1).forEach(l => { const m = l.match(/^\d+,"(.*?)","(\d{4})"/); if (m) pins[m[1]] = m[2]; });
    ok(Object.keys(pins).length === 6, 'teams.csv lists every team with a PIN');
    ok((await post('/api/login', { name: 'Alpha Bots', pin: '0000' })).s === 401, 'wrong PIN refused');
    ok((await post('/api/login', { name: 'Nobody', pin: '1234' })).s === 401, 'team not on the list refused');
    const tok = {}; for (const n of ['Alpha Bots', 'Beta', 'Gamma', 'Delta', 'Eps', 'Zeta']) tok[n] = (await post('/api/login', { name: n.toLowerCase(), pin: pins[n] })).j.token;
    ok(Object.values(tok).every(Boolean), 'login works with name (any case) and PIN');
    ok((await snap(tok['Alpha Bots'])).me.balance === 100, 'balance before the quiz is the base JC only');

    /* ---- quiz setup ---- */
    ok((await post('/api/quiz/start', { token: tok.Beta })).s === 400, 'quiz refuses to start before the organiser opens it');
    const badQ = await org('quiz/load', { questions: [{ id: 'x', type: 'mcq', text: 'q', options: ['a'], answer: 5, marks: 1 }] });
    ok(badQ.s === 400 && badQ.j.details && badQ.j.details.length >= 1, 'bad questions are rejected with a list of problems');
    ok((await orgGet('quiz')).t.includes('H-bridge'), 'organiser sees the loaded questions and answers');
    ok((await org('quiz/status', { status: 'open' })).s === 200, 'organiser opens the quiz');

    /* ---- quiz taking: one paper, one overall clock ---- */
    const deltaStart = Date.now();
    ok((await post('/api/quiz/start', { token: tok.Delta })).s === 200, 'Delta starts the quiz and then leaves it running');
    const first = (await snap(tok.Delta)).me.quiz;
    ok(first.state === 'running' && first.total === 4 && first.totalSec === 8 && first.endsAt > Date.now() && first.q === undefined, 'the live stream carries only the status and the overall clock, not the questions');
    const paperD = await getPaper(tok.Delta), dm1 = paperD.questions.find(q => q.id === 'm1');
    ok(paperD.questions.length === 4 && paperD.questions.every(q => q.scheme && q.type) && !JSON.stringify(paperD).includes('"answer"') && !JSON.stringify(paperD).includes('keywords') && !JSON.stringify(paperD).includes('seconds'), 'the paper shows every question and its marking, with no right answers and no per-question timer');
    ok((await post('/api/quiz/answer', { token: tok.Delta, qid: 'zzz', resp: 0 })).s === 400, 'saving an answer to an unknown question is refused');
    ok((await post('/api/quiz/answer', { token: tok.Delta, qid: 'm1', resp: 99 })).s === 400, 'an impossible option is refused');
    ok((await post('/api/quiz/answer', { token: tok.Delta, qid: 'm1', resp: idxOf(dm1, 'H-bridge driver') })).s === 200, 'Delta saves one right answer and leaves the rest');
    const again = await getPaper(tok.Delta);
    ok(again.saved.m1 === idxOf(dm1, 'H-bridge driver') && again.endsAt === paperD.endsAt, 'reloading the page returns the saved answer and the same end time');
    ok((await getPaper('nope')).s === 401, 'the paper needs a valid team');

    ok((await takeQuiz(tok['Alpha Bots'], [partial, perfect])).s === 200, 'Alpha saves a wrong set, changes every answer, then submits');
    ok((await takeQuiz(tok.Beta, partial)).s === 200, 'Beta gives partial answers');
    ok((await takeQuiz(tok.Gamma, skipAll)).s === 200, 'Gamma skips everything');
    const sa = await snap(tok['Alpha Bots']);
    const ta = await teamOf('Alpha Bots'), tb = await teamOf('Beta'), tg = await teamOf('Gamma');
    ok(ta.points === 12 && ta.quizJc === 120 && sa.me.balance === 220, 'last saved answers count: 12 points = 120 JC on top of base 100 JC');
    ok(tb.points === 4.5, 'partial marks: -1 wrong, 2 part, 1.5 close, 2 keywords = 4.5 (got ' + tb.points + ')');
    ok((await snap(tok.Beta)).me.balance === 145, 'Beta balance is 100 + 45');
    ok(tg.points === 0 && (await snap(tok.Gamma)).me.balance === 100, 'skipping scores 0, balance stays at base');
    const meStr = JSON.stringify(sa.me);
    ok(sa.me.quiz.state === 'done' && sa.me.quiz.answered === 4 && !/points|quizJc|quizPoints|jcPerPoint|baseJc|"jc"/.test(meStr), 'teams never receive their quiz points or quiz JC');
    ok((await org('quiz/reveal', { on: true })).s === 404, 'there is no way to reveal scores to teams');
    ok((await post('/api/quiz/answer', { token: tok['Alpha Bots'], qid: 'm1', resp: 0 })).s === 409, 'cannot change answers after submitting');
    ok((await post('/api/quiz/submit', { token: tok['Alpha Bots'] })).s === 200, 'submitting twice is harmless');

    /* ---- organiser marking ---- */
    const rev = JSON.parse((await orgGet('quiz/team?name=Beta')).t);
    ok(rev.rows.length === 4 && rev.points === 4.5, 'review lists every question with the answer given');
    ok((await org('quiz/mark', { name: 'Beta', qid: 'm1', marks: 99 })).s === 400, 'override outside the question marks refused');
    ok((await org('quiz/mark', { name: 'Beta', qid: 'm1', marks: 0 })).s === 200 && (await teamOf('Beta')).points === 5.5, 'manual override replaces the automatic marks');
    ok((await org('quiz/mark', { name: 'Beta', qid: 'm1', marks: null })).s === 200 && (await teamOf('Beta')).points === 4.5, 'override can go back to automatic');

    /* ---- settings: base JC, multiplier, quiz time ---- */
    ok((await org('settings', { jcPerPoint: 20 })).s === 200 && (await snap(tok['Alpha Bots'])).me.balance === 340, 'multiplier change recalculates balances (100 + 12 x 20)');
    ok((await org('settings', { baseJc: -5 })).s === 400, 'invalid setting refused');
    ok((await org('settings', { quizSec: 600 })).s === 400, 'the quiz time cannot change while the quiz is open');
    await org('settings', { jcPerPoint: 10, baseJc: 100 });

    /* ---- Delta runs out of time, then the quiz is closed on Eps ---- */
    await sleep(Math.max(0, 11900 - (Date.now() - deltaStart)));
    ok((await post('/api/quiz/answer', { token: tok.Delta, qid: 'm2', resp: [0] })).s === 409, 'a save after the time is up is refused');
    const dv = (await snap(tok.Delta)).me.quiz;
    ok(dv.state === 'done' && dv.answered === 1, 'when the overall time ends the paper is submitted with the answers saved so far');
    ok((await teamOf('Delta')).points === 2, 'the answer saved before time ran out is marked (2 points)');
    ok((await post('/api/quiz/start', { token: tok.Eps })).s === 200, 'Eps starts late and is still answering');
    await post('/api/quiz/answer', { token: tok.Eps, qid: 'm1', resp: idxOf((await getPaper(tok.Eps)).questions.find(q => q.id === 'm1'), 'H-bridge driver') });
    ok((await org('quiz/status', { status: 'closed' })).s === 200, 'organiser closes the quiz');
    ok((await snap(tok.Eps)).me.quiz.state === 'done' && (await teamOf('Eps')).points === 2, 'closing the quiz submits teams still answering, keeping their saved answers');
    ok((await post('/api/quiz/start', { token: tok.Zeta })).s === 400, 'a new team cannot start a closed quiz');


    /* ---- shop list: loading, checking, formats (before any purchase) ---- */
    const catalog = async () => (await fetch(B + '/api/catalog')).json();
    const v0 = (await catalog()).ver;
    const badList = await org('items/load', { text: 'category,name,price,stock\nSensors,Bad price,0,1\nSensors,Neg stock,5,-1' });
    ok(badList.s === 400 && badList.j.details.length === 2 && (await catalog()).ver === v0 && (await catalog()).items.length === 2, 'a list with problems is refused with a list of them, and nothing changes');
    ok((await org('items/load', { text: 'category,name,price,stock\nA,Same,5,1\nA,same,6,1' })).s === 400, 'the same item twice in one category is refused');
    ok((await org('items/load', { text: 'name,stock\nX,1' })).s === 400, 'a header without a price column is refused');
    ok((await org('items/load', { text: '[ not json' })).s === 400, 'broken JSON is refused with a message');
    const LIST = 'category,name,price,stock,qty,limit\nSensors,HC-SR04 ultrasonic,10,1,1,\nMotors,BO gear motor,8,5,1,2\nEssentials,"ESP32 board, WiFi",30,2,1,\nEssentials,Zip ties,5,3,2,\nChassis,Gimbal frame,150,3,1,\n';
    const ld = await org('items/load', { text: LIST });
    ok(ld.s === 200 && ld.j.count === 5 && ld.j.units === 14, 'a CSV list loads: 5 items, 14 units');
    const C = await catalog(), idOf = n => (C.items.find(i => i.name === n) || {}).id;
    const ESP = idOf('ESP32 board, WiFi'), ZIP = idOf('Zip ties'), HC = idOf('HC-SR04 ultrasonic'), BO = idOf('BO gear motor'), GIM = idOf('Gimbal frame');
    ok(C.ver > v0 && C.items[0].cat === 'Essentials' && C.items[1].cat === 'Essentials' && ESP && ZIP && HC && BO && GIM, 'essentials are listed first and a name with a comma survives the CSV');
    ok(C.items.find(i => i.id === BO).limit === 2 && C.items.find(i => i.id === ZIP).qty === 2 && C.items.find(i => i.id === HC).limit === 0, 'price, stock, pieces per pack and per-team limit are read');
    ok((await snap(tok.Alpha || tok['Alpha Bots'])).left[ESP] === 2 && (await snap(tok.Beta)).ver === C.ver, 'teams see the live stock and the list version');

    /* ---- stage gating: quiz -> design -> shop -> closed ---- */
    ok((await post('/api/buy', { token: tok.Gamma, item: ESP })).s === 409, 'nobody can buy during the quiz stage');
    ok((await org('stage', { stage: 'design' })).s === 200 && (await snap(tok.Beta)).state.stage === 'design', 'design stage reaches the teams');
    const dl = await post('/api/buy', { token: tok['Alpha Bots'], item: ESP });
    ok(dl.s === 409 && dl.j.error.includes('Buying opens'), 'in the design round a team that is not cleared cannot buy');
    ok((await org('cleared', { name: 'Alpha Bots', on: true })).s === 200, 'organiser clears Alpha to buy early');
    ok((await snap(tok['Alpha Bots'])).me.canBuy === true && (await snap(tok.Beta)).me.canBuy === false, 'only the cleared team can buy during the design round');
    ok((await post('/api/buy', { token: tok['Alpha Bots'], item: ESP })).s === 200, 'Alpha buys an essential early');
    let sA = await snap(tok['Alpha Bots']);
    ok(sA.me.balance === 190 && sA.me.spent === 30 && sA.left[ESP] === 1, 'balance drops by the price and stock drops by one (190 JC, 1 left)');
    ok((await post('/api/buy', { token: tok['Alpha Bots'], item: ZIP })).s === 429, 'two taps within a quarter of a second are slowed down');
    ok((await org('stage', { stage: 'shop' })).s === 200, 'organiser opens the shop');

    /* ---- stock is shared and runs out ---- */
    await sleep(300);
    ok((await post('/api/buy', { token: tok.Beta, item: ESP })).s === 200, 'Beta buys the last ESP32');
    ok((await snap(tok.Gamma)).left[ESP] === 0, 'every team sees the stock at 0 straight away');
    const so = await post('/api/buy', { token: tok.Gamma, item: ESP });
    ok(so.s === 409 && so.j.error.includes('sold out') && (await snap(tok.Gamma)).me.balance === 100, 'a sold-out item cannot be bought and charges nothing');
    const race = await Promise.all([post('/api/buy', { token: tok.Delta, item: HC }), post('/api/buy', { token: tok.Eps, item: HC })]);
    ok(race.map(r => r.s).sort().join() === '200,409' && (await snap(tok.Beta)).left[HC] === 0, 'two teams racing for the last unit: exactly one gets it');
    const nj = await post('/api/buy', { token: tok.Gamma, item: GIM });
    ok(nj.s === 409 && nj.j.error.includes('Not enough JC') && (await snap(tok.Gamma)).left[GIM] === 3, 'not enough JC: refused and stock untouched (100 JC vs 150)');
    ok((await post('/api/buy', { token: tok.Gamma, item: BO, n: 3 })).j.error.includes('Limit'), 'per-team limit: 3 motors refused (limit 2)');
    await sleep(300);
    ok((await post('/api/buy', { token: tok.Gamma, item: BO, n: 2 })).s === 200 && (await snap(tok.Gamma)).me.balance === 84, 'buying 2 at once charges 2 x 8 = 16 JC');
    await sleep(300);
    ok((await post('/api/buy', { token: tok.Gamma, item: BO })).j.error.includes('Limit'), 'the limit counts what the team already owns');
    ok((await post('/api/buy', { token: tok.Delta, item: BO, n: 2 })).s === 200, 'another team has its own limit');
    await sleep(300);
    const only = await post('/api/buy', { token: tok.Eps, item: BO, n: 2 });
    ok(only.s === 409 && only.j.error.includes('Only 1'), 'asking for more than is left is refused (only 1 motor left)');
    await sleep(300);
    ok((await post('/api/buy', { token: tok.Eps, item: BO })).s === 200 && (await snap(tok.Eps)).left[BO] === 0, 'the last motor goes to the next team');
    ok((await post('/api/buy', { token: tok.Zeta, item: ZIP, n: 0 })).s === 400 && (await post('/api/buy', { token: tok.Zeta, item: ZIP, n: 21 })).s === 400 && (await post('/api/buy', { token: tok.Zeta, item: ZIP, n: 1.5 })).s === 400, 'bad quantities are refused');
    ok((await post('/api/buy', { token: tok.Zeta, item: 999 })).s === 404 && (await post('/api/buy', { token: 'nope', item: ZIP })).s === 401, 'unknown item or team is refused');
    await sleep(300);
    ok((await post('/api/buy', { token: tok['Alpha Bots'], item: ZIP, n: 2 })).s === 200, 'Alpha buys 2 packs of zip ties');
    sA = await snap(tok['Alpha Bots']);
    ok(sA.me.balance === 180 && sA.me.kit.length === 2 && sA.me.own[ZIP] === 2 && sA.left[ZIP] === 1, 'kit, owned count and stock are right (180 JC, 1 pack left)');
    ok(!('buys' in sA) && !JSON.stringify(await snap(tok.Gamma)).includes('Alpha Bots'), 'teams never see other teams\' purchases');

    /* ---- pause and close ---- */
    ok((await org('pause', { on: true })).s === 200, 'organiser pauses the shop');
    const pz = await post('/api/buy', { token: tok.Zeta, item: ZIP });
    ok(pz.s === 409 && pz.j.error.includes('paused') && (await snap(tok.Zeta)).state.paused === true, 'buying is refused while paused');
    await org('pause', { on: false });
    ok((await post('/api/buy', { token: tok.Zeta, item: ZIP })).s === 200 && (await snap(tok.Zeta)).left[ZIP] === 0, 'buying works again after resume');
    ok((await org('stage', { stage: 'closed' })).s === 200 && (await post('/api/buy', { token: tok.Delta, item: GIM })).j.error.includes('closed'), 'a closed shop refuses purchases');
    await org('stage', { stage: 'shop' });
    ok((await org('notice', { text: 'Shop closes in 10 minutes' })).s === 200 && (await snap(tok.Beta)).state.notice.text === 'Shop closes in 10 minutes', 'announcement reaches teams');

    /* ---- restock, refund, handover ---- */
    const v1 = (await catalog()).ver;
    ok((await org('items/stock', { id: ESP, delta: 2 })).s === 200 && (await snap(tok.Gamma)).left[ESP] === 2 && (await catalog()).ver > v1 && (await catalog()).items.find(i => i.id === ESP).stock === 4, 'organiser adds stock: teams see it and the total updates');
    ok((await org('items/stock', { id: ESP, delta: -10 })).s === 400 && (await org('items/stock', { id: ESP, delta: 0 })).s === 400, 'stock cannot drop below what is sold, and 0 is refused');
    ok((await post('/api/buy', { token: tok.Gamma, item: ESP })).s === 200 && (await snap(tok.Gamma)).me.balance === 54, 'the restocked unit can be bought');
    const orgS = await osnap();
    const alphaEsp = orgS.buys.find(b => b.team === 'Alpha Bots' && b.item === ESP);
    ok((await org('handover', { name: 'Alpha Bots', done: true })).s === 200 && (await org('refund', { id: alphaEsp.id })).s === 400, 'a team marked as handed over cannot be refunded');
    await org('handover', { name: 'Alpha Bots', done: false });
    ok((await org('refund', { id: 99999 })).s === 404, 'unknown purchase refused');
    const lb = (await snap(tok.Beta)).left[ESP];
    ok((await org('refund', { id: alphaEsp.id })).s === 200, 'organiser refunds a purchase');
    sA = await snap(tok['Alpha Bots']);
    ok(sA.me.balance === 210 && sA.left[ESP] === lb + 1 && sA.me.kit.length === 1, 'the refund returns the JC and puts the unit back in stock');

    /* ---- locks once buying has started ---- */
    ok((await org('settings', { baseJc: 5 })).s === 400, 'settings are locked once buying has started');
    ok((await org('quiz/mark', { name: 'Beta', qid: 'm1', marks: 1 })).s === 400, 'quiz marks are locked');
    ok((await org('stage', { stage: 'quiz' })).s === 400, 'cannot go back to the quiz stage');
    ok((await org('items/load', { text: LIST })).s === 400, 'the shop list cannot be replaced after purchases');
    ok((await org('kick', { name: 'Alpha Bots' })).s === 400, 'a team with purchases cannot be removed');
    ok((await org('adjust', { name: 'Alpha Bots', delta: -10, note: 'penalty' })).s === 200 && (await snap(tok['Alpha Bots'])).me.balance === 200, 'organiser can still adjust a balance');
    ok((await org('teams/import', { text: 'Eta' })).j.added === 1 && (await org('kick', { name: 'Eta' })).s === 200, 'teams can still be added, and removed while they have no purchases');

    /* ---- exports ---- */
    ok((await org('handover', { name: 'Beta', done: true })).s === 200, 'handover ticked');
    const exp = (await orgGet('export.csv')).t;
    ok(exp.includes('Zip ties x4') && exp.includes('"ESP32 board, WiFi x1"') && exp.split('\n')[0].includes('quiz_points') && /"Beta".*?,4\.5,45,/.test(exp), 'final CSV lists what each team bought (zip ties x4 = 2 packs of 2) with quiz points and JC');
    const sales = (await orgGet('sales.csv')).t.split('\n');
    ok(sales.length > 8 && sales[0].includes('total_jc'), 'sales CSV has one row per purchase');
    ok((await orgGet('stock.csv')).t.includes('"Gimbal frame",1,150,3,0,3,') && (await orgGet('quiz.csv')).t.split('\n')[0].includes('m1,m2,n1,t1'), 'stock and quiz CSVs are right');

    /* ---- restart keeps everything ---- */
    await new Promise(r => { srv.once('exit', r); srv.kill(); });
    startServer(); await waitUp();
    const sB = await snap(tok.Beta), cat2 = await catalog();
    ok(sB.me.balance === 115 && sB.left[HC] === 0 && sB.left[ESP] === lb + 1 && cat2.items.length === 5 && sB.state.stage === 'shop', 'after a restart balances, stock, stage and the shop list are all still there');

    /* ---- reset keeps questions, settings and the shop list; stock goes back on the shelf ---- */
    ok((await org('reset', {})).s === 400 && (await org('reset', { confirm: 'RESET' })).s === 200, 'reset needs the word RESET');
    ok((await (await fetch(B + '/healthz')).json()).teams === 0, 'reset clears teams');
    ok(JSON.parse((await orgGet('quiz')).t).questions.length === 4, 'reset keeps the loaded questions');
    const cat3 = await catalog();
    ok(cat3.items.length === 5 && (await orgGet('stock.csv')).t.includes('"Sensors"') && !(await orgGet('stock.csv')).t.includes(',0,1,0,'), 'reset keeps the shop list and clears all sales');
    ok((await fetch(B + '/assets/app.css')).status === 200 && (await fetch(B + '/assets/..%2fserver.js')).status === 404, 'static files served safely');
    ok((await fetch(B + '/')).status === 200 && (await fetch(B + '/organiser')).status === 200, 'both pages are served');
  } catch (e) { bad++; console.log('  ERROR:', e); }
  srv.kill();
  console.log(`${pass} checks passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
})();
