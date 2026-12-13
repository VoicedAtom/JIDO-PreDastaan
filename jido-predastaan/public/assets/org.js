'use strict';
(() => {
  let CFG, SNAP = null, off = 0, key = sessionStorage.getItem('jido_org_key') || '', tab = 'teams', abort = null;
  const shownPins = new Set(); let adjFor = null, revFor = null, slips = false, QZ = null, setSig = '';
  const V = { gate: $('#v-gate'), con: $('#v-con') };
  const H = () => ({ 'X-Organiser-Key': key });
  const setHTML = (el, html) => { if (el.__h !== html) { el.innerHTML = html; el.__h = html; } };
  const st = () => SNAP.state;
  const post = (name, body) => api('/api/org/' + name, body || {}, H());
  const pts = n => (Math.round(n * 100) / 100).toLocaleString('en-IN');
  const errHTML = x => `<p class="err">${esc(x.message)}</p>` + (x.details ? `<ul class="errlist">${x.details.map(d => `<li>${esc(d)}</li>`).join('')}</ul>` : '');
  const itemOf = id => SNAP.items.find(i => i.id === id);
  const tagOf = name => (SNAP.teams.find(t => t.name === name) || {}).tag || '';

  /* ---------- sign in and stream ---------- */
  async function start() {
    CFG = await api('/api/config');
    if (key) { try { await api('/api/org/ping', null, H()); return enter(); } catch (e) { /* fall to gate */ } }
    V.gate.hidden = false; V.con.hidden = true;
  }
  $('#f-key').addEventListener('submit', async e => {
    e.preventDefault(); key = $('#k-in').value; $('#k-err').textContent = '';
    try { await api('/api/org/ping', null, H()); sessionStorage.setItem('jido_org_key', key); enter(); }
    catch (x) { $('#k-err').textContent = x.message; }
  });
  function enter() { V.gate.hidden = true; V.con.hidden = false; stream(); }
  $('#o-lock').addEventListener('click', () => { sessionStorage.removeItem('jido_org_key'); key = ''; if (abort) abort.abort(); SNAP = null; V.con.hidden = true; V.gate.hidden = false; $('#k-in').value = ''; });
  async function stream() {
    if (abort) abort.abort();
    abort = new AbortController(); const mine = abort;
    for (;;) {
      try {
        const r = await fetch('/api/org/events', { headers: H(), signal: mine.signal });
        if (r.status === 401 || r.status === 429) { $('#o-lock').click(); toast('Organiser key was refused.', 'bad'); return; }
        const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '';
        $('#o-conn').hidden = true;
        for (;;) {
          const { value, done } = await rd.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i; while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const line = chunk.split('\n').find(l => l.startsWith('data: '));
            if (line) { SNAP = JSON.parse(line.slice(6)); off = SNAP.now - Date.now(); render(); }
          }
        }
      } catch (e) { if (mine.signal.aborted) return; }
      $('#o-conn').hidden = false;
      await new Promise(r => setTimeout(r, 2000));
      if (mine.signal.aborted) return;
    }
  }
  async function act(name, body, okMsg) {
    try { await api('/api/org/' + name, body || {}, H()); if (okMsg) toast(okMsg, 'good', 2200); return true; }
    catch (x) { toast(x.message, 'bad', 4500); return false; }
  }
  async function download(path, file) {
    try {
      const r = await fetch(path, { headers: H() }); if (!r.ok) throw new Error('Download failed.');
      const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = file; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (x) { toast(x.message, 'bad'); }
  }

  /* ---------- control bar ---------- */
  const STAGES = [['quiz', '1. Quiz'], ['design', '2. Design round'], ['shop', '3. Shop open'], ['closed', '4. Shop closed']];
  const FILES = { 'export.csv': 'jido-final-results.csv', 'sales.csv': 'jido-sales.csv', 'stock.csv': 'jido-stock.csv', 'teams.csv': 'jido-teams-and-pins.csv', 'quiz.csv': 'jido-quiz-marks.csv' };
  function renderCtl() {
    const s = st(), buys = SNAP.buys.length > 0;
    setHTML($('#c-stage'), STAGES.map(([k, l]) => `<button data-stage="${k}" aria-pressed="${s.stage === k}" ${buys && k === 'quiz' ? 'disabled' : ''}>${l}</button>`).join(''));
    setHTML($('#c-acts'), s.stage === 'design' || s.stage === 'shop' ? (s.paused ? '<button class="btn good" data-act="resume">Resume shop</button>' : '<button class="btn signal" data-act="pause">Pause shop</button>') : '');
    $('#c-text').placeholder = s.notice ? 'Showing: ' + s.notice.text : 'Announcement shown to every team';
    const word = { quiz: 'QUIZ', design: 'DESIGN', shop: 'SHOP', closed: 'CLOSED' }[s.stage];
    $('#c-time').textContent = s.paused && (s.stage === 'design' || s.stage === 'shop') ? 'PAUSED' : word;
    const left = SNAP.items.reduce((a, i) => a + i.left, 0), tot = SNAP.items.reduce((a, i) => a + i.stock, 0);
    $('#c-label').textContent = s.stage === 'quiz' ? `Quiz ${{ idle: 'not open yet', open: 'open', closed: 'closed' }[SNAP.quiz.status]}`
      : s.stage === 'design' ? `Teams are planning. ${SNAP.teams.filter(t => t.cleared).length} cleared to buy early`
      : `${left} of ${tot} units left in stock`;
    $('#c-clk').classList.toggle('hot', !!s.paused);
  }
  $('#c-stage').addEventListener('click', e => {
    const b = e.target.closest('[data-stage]'); if (!b || b.disabled) return;
    const k = b.dataset.stage;
    if (k === 'shop' && !confirm(`Open the shop to all ${SNAP.teams.length} teams? Base JC and the quiz multiplier lock with the first purchase.`)) return;
    if (k === 'closed' && !confirm('Close the shop? Teams can no longer buy.')) return;
    act('stage', { stage: k }, 'Stage changed');
  });
  $('#c-acts').addEventListener('click', e => { const a = e.target.closest('[data-act]'); if (a) act('pause', { on: a.dataset.act === 'pause' }, a.dataset.act === 'pause' ? 'Shop paused' : 'Shop resumed'); });
  $('#c-say').addEventListener('submit', async e => { e.preventDefault(); if (await act('notice', { text: $('#c-text').value }, 'Announcement sent')) $('#c-text').value = ''; });
  $('#c-clr').addEventListener('click', () => act('notice', { text: '' }, 'Announcement cleared'));

  /* ---------- tabs ---------- */
  const TABS = ['teams', 'quiz', 'stock', 'sales', 'handover', 'log', 'setup'];
  $$('.tabs button').forEach(b => b.addEventListener('click', () => {
    tab = b.dataset.tab; $$('.tabs button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
    TABS.forEach(t => { $('#tab-' + t).hidden = t !== tab; });
    if (tab === 'quiz') loadQuiz();
    if (SNAP) render();
  }));
  $('#t-q').addEventListener('input', () => { if (SNAP) renderTeams(); });
  $('#l-nobids').addEventListener('change', () => { if (SNAP) renderLog(); });
  document.addEventListener('click', e => { const b = e.target.closest('[data-dl]'); if (b) download('/api/org/' + b.dataset.dl, FILES[b.dataset.dl]); });

  function render() {
    renderCtl();
    $('#o-meta').textContent = `${SNAP.teams.length} teams, ${SNAP.buys.length} purchases`;
    ({ teams: renderTeams, quiz: renderQuizTab, stock: renderStock, sales: renderSales, handover: renderHandover, log: renderLog, setup: renderSetup })[tab]();
  }

  /* ---------- teams ---------- */
  const readFile = (input, target) => input.addEventListener('change', async () => { const f = input.files[0]; if (f) target.value = await f.text(); });
  readFile($('#imp-file'), $('#imp-text')); readFile($('#sk-file'), $('#sk-text')); readFile($('#qz-file'), $('#qz-json'));
  $('#imp-go').addEventListener('click', async () => {
    const m = $('#imp-msg');
    try {
      const r = await post('teams/import', { text: $('#imp-text').value });
      m.innerHTML = `<p class="okline">Added ${r.added} team${r.added === 1 ? '' : 's'}.</p>` + (r.skipped.length ? `<ul class="errlist">${r.skipped.slice(0, 15).map(x => `<li>Line ${x.line}: ${esc(x.name)} (${esc(x.reason)})</li>`).join('')}${r.skipped.length > 15 ? `<li>and ${r.skipped.length - 15} more</li>` : ''}</ul>` : '');
      if (r.added) $('#imp-text').value = '';
    } catch (x) { m.innerHTML = errHTML(x); }
  });
  $('#t-slips').addEventListener('click', () => { slips = !slips; $('#t-slips').textContent = slips ? 'Back to team table' : 'Print PIN slips'; renderTeams(); });

  const qchip = t => t.qstate === 'done' ? '<span class="chip good">done</span>' : t.qstate === 'running' ? '<span class="chip brass">in progress</span>' : '<span class="chip">not started</span>';
  function renderTeams() {
    const q = $('#t-q').value.trim().toLowerCase();
    const ts = SNAP.teams.slice().sort((a, b) => a.no - b.no).filter(t => !q || t.name.toLowerCase().includes(q) || t.tag.toLowerCase().includes(q));
    if (slips) {
      setHTML($('#t-tbl'), `<div class="toolbar noprint"><button class="btn sm primary" onclick="window.print()">Print</button><span class="hint">Cut the slips and hand one to each team.</span></div><div class="slips">${ts.map(t => `<div class="hcard"><h4>${esc(t.name)}</h4><p class="small">Team no. ${t.no}</p><p>PIN <b class="num" style="font-size:30px;letter-spacing:.2em">${esc(t.pin)}</b></p><p class="small">Log in at ${esc(location.origin)}/</p></div>`).join('') || '<p class="mute">No teams.</p>'}</div>`);
      return;
    }
    const rows = ts.map(t => `<tr><td class="nowrap"><b class="num">${esc(t.tag)}</b></td><td>${esc(t.name)}</td>
      <td>${shownPins.has(t.name) ? `<b class="num">${esc(t.pin)}</b>` : `<button class="btn sm quiet" data-pin="${esc(t.name)}">Show</button>`}</td>
      <td>${qchip(t)}${t.qtotal ? `<div class="hint">${t.qdone}/${t.qtotal} answered</div>` : ''}</td>
      <td class="num">${pts(t.points)}</td><td class="num">${fmt(t.quizJc)}</td>
      <td class="nowrap"><label class="chk" title="Lets this team buy during the design round, before the shop opens for everyone"><input type="checkbox" data-clr="${esc(t.name)}" ${t.cleared ? 'checked' : ''}> Can buy early</label></td>
      <td class="num">${fmt(t.balance)}${t.adj ? `<div class="hint">${t.adj > 0 ? '+' : ''}${fmt(t.adj)} adjusted</div>` : ''}</td>
      <td class="num">${t.units}</td>
      <td class="nowrap"><button class="btn sm quiet" data-rev="${esc(t.name)}">Quiz</button> <button class="btn sm quiet" data-adj="${esc(t.name)}">Balance</button> <button class="btn sm quiet" data-kick="${esc(t.name)}">Remove</button></td></tr>`).join('');
    setHTML($('#t-tbl'), `<div class="tbl"><div class="scroll"><table><thead><tr><th>No.</th><th>Team</th><th>PIN</th><th>Quiz</th><th>Points</th><th>Quiz JC</th><th>Early buying</th><th>Balance</th><th>Bought</th><th>Actions</th></tr></thead><tbody>${rows || '<tr><td colspan="10" class="mute">No teams yet. Add them above.</td></tr>'}</tbody></table></div></div>`);
  }
  $('#t-tbl').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.pin) { shownPins.add(b.dataset.pin); renderTeams(); }
    else if (b.dataset.rev) openReview(b.dataset.rev);
    else if (b.dataset.adj) { adjFor = b.dataset.adj; $('#a-title').textContent = 'Adjust balance: ' + adjFor; $('#a-amt').value = ''; $('#a-note').value = ''; $('#dlg-adj').showModal(); }
    else if (b.dataset.kick && confirm(`Remove team "${b.dataset.kick}"? Their quiz answers are deleted.`)) await act('kick', { name: b.dataset.kick }, 'Team removed');
  });
  $('#t-tbl').addEventListener('change', e => { if (e.target.dataset.clr) act('cleared', { name: e.target.dataset.clr, on: e.target.checked }); });
  $('#a-x').addEventListener('click', () => $('#dlg-adj').close());
  $('#f-adj').addEventListener('submit', async e => { if (e.submitter && e.submitter.id === 'a-ok') await act('adjust', { name: adjFor, delta: Number($('#a-amt').value), note: $('#a-note').value }, 'Balance updated'); });

  /* ---------- quiz ---------- */
  const rightText = q => q.type === 'mcq' ? q.options[q.answer] : q.type === 'multi' ? q.answer.map(i => q.options[i]).join(', ') :
    q.type === 'numeric' ? String(q.answer) + (q.tolerance ? ` (within ${q.tolerance})` : '') : ((q.answer || []).join(' / ') || '(key points only)');
  const respText = x => x.resp == null ? (x.answered ? '(skipped or no answer)' : '(not reached)') : x.type === 'mcq' ? x.options[x.resp] : x.type === 'multi' ? x.resp.map(i => x.options[i]).join(', ') : String(x.resp);
  async function loadQuiz() { try { QZ = await api('/api/org/quiz', null, H()); if (SNAP && tab === 'quiz') renderQuizTab(); } catch (e) { /* retry on the next tick */ } }
  setInterval(() => { if (SNAP && tab === 'quiz' && !V.con.hidden) loadQuiz(); }, 5000);
  function renderQuizTab() {
    const Q = SNAP.quiz, s = st(), locked = SNAP.buys.length > 0, nT = SNAP.teams.length;
    let btns = '';
    if (!locked) btns = Q.status === 'open' ? '<button class="btn signal" data-qz="closed">Close quiz now</button>'
      : `<button class="btn primary" data-qz="open" ${!Q.count || s.stage !== 'quiz' ? 'disabled' : ''}>${Q.status === 'closed' ? 'Reopen quiz' : 'Open quiz to teams'}</button>`;
    setHTML($('#qz-ctl'), `<h3>Quiz: ${{ idle: 'not open yet', open: 'open', closed: 'closed' }[Q.status]}</h3>
      <p class="mute">${Q.count} question${Q.count === 1 ? '' : 's'} loaded. ${Q.started} of ${nT} teams started, ${Q.done} finished.</p>
      ${s.stage !== 'quiz' && !locked ? '<p class="hint">Switch to the Quiz stage in the top bar to open the quiz.</p>' : ''}
      ${locked ? '<p class="hint">Purchases have started, so the quiz is locked.</p>' : ''}
      <div class="toolbar">${btns}</div>
      <p class="hint">Whole quiz time: <b>${Math.round(Q.totalSec / 6) / 10} minutes</b> per team, counted from the moment that team presses Start. Teams never see their scores.</p>
      <div class="toolbar" style="margin-top:10px"><button class="btn sm" data-dl="quiz.csv">Download quiz marks (CSV)</button><button class="btn sm quiet" data-qz="clear" ${Q.started || Q.status === 'open' || !Q.count ? 'disabled' : ''}>Remove all questions</button></div>`);
    if (QZ) {
      const stat = id => QZ.stats.find(x => x.id === id) || { n: 0, full: 0, skip: 0, avg: 0 };
      const rows = QZ.questions.map((q, i) => { const k = stat(q.id); return `<tr><td>${i + 1}</td><td class="nowrap">${esc(q.id)}</td><td>${q.type}</td><td class="num">${pts(q.marks)}${q.negative ? `<div class="hint">-${q.negative} wrong</div>` : ''}</td><td>${esc(q.text)}<div class="hint">Right answer: ${esc(rightText(q))}</div></td><td class="num">${k.n}</td><td class="num">${k.full}</td><td class="num">${k.skip}</td><td class="num">${k.avg}</td></tr>`; }).join('');
      setHTML($('#qz-qs'), `<div class="tbl"><h3>Questions and how teams did</h3><div class="scroll"><table><thead><tr><th>#</th><th>Id</th><th>Type</th><th>Marks</th><th>Question</th><th>Answered</th><th>Full marks</th><th>Skipped</th><th>Avg marks</th></tr></thead><tbody>${rows || '<tr><td colspan="9" class="mute">No questions loaded.</td></tr>'}</tbody></table></div></div>`);
    }
    const ts = SNAP.teams.slice().sort((a, b) => b.points - a.points || a.no - b.no);
    setHTML($('#qz-teams'), `<div class="tbl"><h3>Team scores</h3><div class="scroll"><table><thead><tr><th>#</th><th>Team</th><th>Status</th><th>Answered</th><th>Points</th><th>Quiz JC</th><th></th></tr></thead><tbody>${ts.map((t, i) => `<tr><td>${i + 1}</td><td>${esc(t.name)}</td><td>${qchip(t)}</td><td class="num">${t.qtotal ? t.qdone + '/' + t.qtotal : '-'}</td><td class="num">${pts(t.points)}</td><td class="num">${fmt(t.quizJc)}</td><td><button class="btn sm quiet" data-rev="${esc(t.name)}">Review</button></td></tr>`).join('') || '<tr><td colspan="7" class="mute">No teams.</td></tr>'}</tbody></table></div></div>`);
  }
  $('#tab-quiz').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.qz === 'open' || b.dataset.qz === 'closed') {
      if (b.dataset.qz === 'closed' && !confirm('Close the quiz now? Teams still answering are cut off.')) return;
      await act('quiz/status', { status: b.dataset.qz }, b.dataset.qz === 'open' ? 'Quiz is open' : 'Quiz closed');
    } else if (b.dataset.qz === 'clear') { if (confirm('Remove all loaded questions?') && await act('quiz/clear', {}, 'Questions removed')) loadQuiz(); }
    else if (b.dataset.rev) openReview(b.dataset.rev);
  });
  $('#qz-sample').addEventListener('click', () => {
    $('#qz-json').value = JSON.stringify([
      { id: 'q1', type: 'mcq', text: 'Which part drives a DC motor in both directions?', options: ['Zener diode', 'H-bridge driver', 'LDR'], answer: 1, marks: 2, negative: 0.5 },
      { id: 'q2', type: 'multi', text: 'Select every distance sensor.', options: ['HC-SR04', 'VL53L0X', 'LDR', 'IR obstacle'], answer: [0, 1, 3], marks: 4 },
      { id: 'q3', type: 'numeric', text: 'Current in amperes: 12 V across 6 ohms?', answer: 2, tolerance: 0.01, marks: 3, partial: [{ within: 0.5, fraction: 0.5 }] },
      { id: 'q4', type: 'text', text: 'What does PWM stand for?', answer: ['pulse width modulation'], keywords: [{ words: ['pulse'], marks: 1 }, { words: ['width'], marks: 1 }, { words: ['modulation'], marks: 1 }], marks: 3 },
    ], null, 2);
  });
  $('#qz-load').addEventListener('click', async () => {
    const m = $('#qz-msg'); let data;
    try { data = JSON.parse($('#qz-json').value); } catch (x) { m.innerHTML = '<p class="err">That is not valid JSON. Check commas, quotes and brackets.</p>'; return; }
    if (data && !Array.isArray(data) && Array.isArray(data.questions)) data = data.questions;
    try { const r = await post('quiz/load', { questions: data }); m.innerHTML = `<p class="okline">Loaded ${r.count} questions, ${pts(r.marks)} marks in total.</p>`; loadQuiz(); }
    catch (x) { m.innerHTML = errHTML(x); }
  });
  async function openReview(name) {
    revFor = name;
    try { renderReview(await api('/api/org/quiz/team?name=' + encodeURIComponent(name), null, H())); if (!$('#dlg-rev').open) $('#dlg-rev').showModal(); }
    catch (x) { toast(x.message, 'bad'); }
  }
  function renderReview(r) {
    $('#rev-title').textContent = `${r.team} (${r.tag}): ${pts(r.points)} points = ${fmt(r.jc)} JC`;
    $('#rev-body').innerHTML = r.rows.length ? r.rows.map((x, i) => `<div class="revrow"><div><b>${i + 1}.</b> ${esc(x.text)} <span class="chip">${pts(x.max)} marks</span></div>
      <p class="small" style="margin-top:6px">Answer given: <b>${esc(respText(x))}</b><br>Right answer: ${esc(rightText(x))}</p>
      <p class="small" style="margin-top:6px">Automatic marks: <b>${x.auto == null ? '-' : pts(x.auto)}</b> (${esc(x.note)}). ${x.answered ? `Override: <input class="in" type="number" step="0.25" data-m="${esc(x.id)}" value="${x.manual === undefined ? '' : x.manual}" placeholder="auto" aria-label="Override marks"> <button class="btn sm" data-save="${esc(x.id)}">Save</button>` : ''}</p></div>`).join('')
      : '<p class="mute">This team has not started the quiz.</p>';
  }
  $('#rev-x').addEventListener('click', () => $('#dlg-rev').close());
  $('#rev-body').addEventListener('click', async e => {
    const b = e.target.closest('[data-save]'); if (!b) return;
    const inp = $(`[data-m="${CSS.escape(b.dataset.save)}"]`, $('#rev-body'));
    if (await act('quiz/mark', { name: revFor, qid: b.dataset.save, marks: inp.value === '' ? null : Number(inp.value) }, 'Marks saved')) openReview(revFor);
  });
  $('#rev-reset').addEventListener('click', async () => {
    if (!confirm(`Clear the quiz attempt of "${revFor}"? Their answers are deleted and they may start again while the quiz is open.`)) return;
    if (await act('quiz/reset-team', { name: revFor }, 'Attempt cleared')) $('#dlg-rev').close();
  });


  /* ---------- stock ---------- */
  const skAmt = {};
  $('#sk-go').addEventListener('click', async () => {
    const m = $('#sk-msg'), txt = $('#sk-text').value;
    if (!txt.trim()) { m.innerHTML = '<p class="err">Paste the list or choose a file first.</p>'; return; }
    if (!confirm('Replace the whole shop list with this one?')) return;
    try { const r = await post('items/load', { text: txt }); m.innerHTML = `<p class="okline">Loaded ${r.count} items, ${fmt(r.units)} units in stock.</p>`; $('#sk-text').value = ''; }
    catch (x) { m.innerHTML = errHTML(x); }
  });
  function stockChip(it) { return it.left <= 0 ? '<span class="chip bad">sold out</span>' : it.left <= Math.max(1, Math.ceil(it.stock * .2)) ? '<span class="chip brass">low</span>' : ''; }
  function renderStock() {
    const ae = document.activeElement; if (ae && ae.tagName === 'INPUT' && ae.closest('#sk-tbl')) return;
    const I = SNAP.items, units = I.reduce((a, i) => a + i.stock, 0), left = I.reduce((a, i) => a + i.left, 0), jc = SNAP.buys.reduce((a, b) => a + b.total, 0);
    setHTML($('#sk-kpi'), `<div class="kpis"><div class="kpi"><small>Items</small><b>${I.length}</b></div><div class="kpi"><small>Units in stock</small><b>${fmt(units)}</b></div><div class="kpi"><small>Sold</small><b>${fmt(units - left)}</b></div><div class="kpi"><small>Left</small><b>${fmt(left)}</b></div><div class="kpi"><small>JC collected</small><b>${fmt(jc)}</b></div></div>`);
    let cur = '', rows = '';
    I.forEach(it => {
      if (it.cat !== cur) { cur = it.cat; rows += `<tr><td colspan="8"><b>${esc(cur)}</b></td></tr>`; }
      rows += `<tr><td>${esc(it.name)}${it.qty > 1 ? `<div class="hint">${it.qty} pieces per purchase</div>` : ''}</td><td class="num">${fmt(it.price)}</td><td class="num">${it.limit || '-'}</td><td class="num">${it.stock}</td><td class="num">${it.sold}</td><td class="num"><b>${it.left}</b> ${stockChip(it)}</td>
        <td class="nowrap stockrow"><input class="in" type="number" min="1" step="1" value="${skAmt[it.id] || 1}" data-sa="${it.id}" aria-label="Units for ${esc(it.name)}"> <button class="btn sm" data-sk="${it.id}" data-sign="1">Add</button> <button class="btn sm quiet" data-sk="${it.id}" data-sign="-1">Remove</button></td></tr>`;
    });
    setHTML($('#sk-tbl'), `<div class="tbl"><div class="scroll"><table><thead><tr><th>Item</th><th>Price (JC)</th><th>Team limit</th><th>Stock</th><th>Sold</th><th>Left</th><th>Change stock</th></tr></thead><tbody>${rows || '<tr><td colspan="7" class="mute">No items. Load a list above.</td></tr>'}</tbody></table></div></div>`);
  }
  $('#sk-tbl').addEventListener('input', e => { if (e.target.dataset.sa) skAmt[e.target.dataset.sa] = Math.max(1, Math.round(Number(e.target.value)) || 1); });
  $('#sk-tbl').addEventListener('click', async e => {
    const b = e.target.closest('[data-sk]'); if (!b) return;
    const id = +b.dataset.sk, n = skAmt[id] || 1;
    await act('items/stock', { id, delta: n * +b.dataset.sign }, `${b.dataset.sign > 0 ? 'Added' : 'Removed'} ${n}`);
  });

  /* ---------- sales ---------- */
  function renderSales() {
    const ts = SNAP.teams.slice().sort((a, b) => b.spent - a.spent || a.no - b.no);
    const stand = ts.map(t => `<tr><td class="nowrap"><b class="num">${esc(t.tag)}</b></td><td>${esc(t.name)}</td><td class="num">${t.units}</td><td class="num">${fmt(t.spent)}</td><td class="num">${fmt(t.balance)}</td></tr>`).join('');
    const buys = SNAP.buys.slice().reverse().map(b => { const it = itemOf(b.item); return `<tr><td class="nowrap">${hhmmss(b.t)}</td><td>${esc(tagOf(b.team))} ${esc(b.team)}</td><td>${esc(it ? it.name : '?')}</td><td class="num">${b.n}</td><td class="num">${fmt(b.total)}</td><td><button class="btn sm quiet" data-refund="${b.id}">Refund</button></td></tr>`; }).join('');
    setHTML($('#tab-sales'), `<div class="toolbar"><button class="btn sm" data-dl="export.csv">Download final results (CSV)</button><button class="btn sm" data-dl="sales.csv">Download sales (CSV)</button></div>
      <div class="tbl"><h3>Teams, by spend</h3><div class="scroll"><table><thead><tr><th>No.</th><th>Team</th><th>Bought</th><th>Spent</th><th>Balance left</th></tr></thead><tbody>${stand || '<tr><td colspan="5" class="mute">No teams.</td></tr>'}</tbody></table></div></div>
      <div class="tbl"><h3>Every purchase, newest first</h3><div class="scroll"><table><thead><tr><th>Time</th><th>Team</th><th>Item</th><th>Packs</th><th>JC</th><th></th></tr></thead><tbody>${buys || '<tr><td colspan="6" class="mute">No purchases yet.</td></tr>'}</tbody></table></div></div>`);
  }
  $('#tab-sales').addEventListener('click', async e => {
    const b = e.target.closest('[data-refund]'); if (!b) return;
    const buy = SNAP.buys.find(x => x.id === +b.dataset.refund); if (!buy) return;
    const it = itemOf(buy.item);
    if (confirm(`Refund ${buy.n} x ${it ? it.name : 'item'} to ${buy.team}? They get ${fmt(buy.total)} JC back and the stock goes back on the shelf.`)) await act('refund', { id: buy.id }, 'Refunded');
  });

  /* ---------- handover ---------- */
  function kitOf(name) {
    const per = new Map();
    for (const b of SNAP.buys) if (b.team === name) per.set(b.item, (per.get(b.item) || 0) + b.n);
    return [...per.entries()].map(([id, n]) => { const it = itemOf(id); return { name: it ? it.name : '?', pieces: n * (it ? it.qty : 1), n, qty: it ? it.qty : 1 }; }).sort((a, b) => a.name.localeCompare(b.name));
  }
  function renderHandover() {
    const ts = SNAP.teams.slice().sort((a, b) => a.no - b.no);
    const need = new Map();
    ts.forEach(t => kitOf(t.name).forEach(r => need.set(r.name, (need.get(r.name) || 0) + r.pieces)));
    const stock = [...need.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([n, q]) => `<tr><td>${esc(n)}</td><td class="num">${q}</td></tr>`).join('');
    const doneN = ts.filter(t => t.handed).length, buyers = ts.filter(t => t.units > 0).length;
    const cards = ts.map(t => {
      const k = kitOf(t.name);
      return `<div class="hcard ${t.handed ? 'done' : ''}"><h4><b class="num">${esc(t.tag)}</b> ${esc(t.name)} ${t.handed ? `<span class="chip good">handed over ${hhmmss(t.handed)}</span>` : ''}</h4>
        ${k.length ? `<ul>${k.map(r => `<li>${esc(r.name)} x${r.pieces}${r.qty > 1 ? ` <span class="hint">(${r.n} pack${r.n === 1 ? '' : 's'})</span>` : ''}</li>`).join('')}</ul>` : '<p class="small mute" style="margin-top:6px">Nothing bought.</p>'}
        <p class="small mute" style="margin-top:6px">JC left: ${fmt(t.balance)}</p>
        <label class="chk noprint" style="margin-top:8px"><input type="checkbox" data-ho="${esc(t.name)}" ${t.handed ? 'checked' : ''}> Components handed over</label></div>`;
    }).join('');
    setHTML($('#tab-handover'), `<div class="toolbar noprint"><button class="btn sm primary" onclick="window.print()">Print checklists</button><button class="btn sm" data-dl="export.csv">Download final results (CSV)</button><span class="chip ${doneN === buyers && buyers ? 'good' : 'brass'}">${doneN} of ${ts.length} handed over</span></div>
      <details class="noprint" style="margin-bottom:14px"><summary class="small" style="cursor:pointer;font-weight:600">Total pieces to bring out of the store</summary><div class="tbl" style="margin-top:8px"><div class="scroll"><table><thead><tr><th>Item</th><th>Pieces</th></tr></thead><tbody>${stock || '<tr><td colspan="2" class="mute">Nothing yet.</td></tr>'}</tbody></table></div></div></details>
      ${cards || '<div class="empty">No teams yet.</div>'}`);
  }
  $('#tab-handover').addEventListener('change', e => { if (e.target.dataset.ho) act('handover', { name: e.target.dataset.ho, done: e.target.checked }); });

  /* ---------- activity ---------- */
  function renderLog() {
    const hide = $('#l-nobids').checked;
    const line = e => {
      const w = `${esc(e.tag || '')} ${esc(e.team || '')}`.trim();
      if (e.type === 'buy') return `${w} bought ${e.n} x ${esc(e.name)} for ${fmt(e.amt)} JC`;
      if (e.type === 'refund') return `Refunded ${e.n} x ${esc(e.name)} to ${esc(e.team)} (${fmt(e.amt)} JC)`;
      return esc(e.text || e.type);
    };
    const items = SNAP.log.slice().reverse().filter(e => !hide || e.type !== 'buy');
    setHTML($('#l-list'), items.map(e => `<li><time>${hhmmss(e.t)}</time>${line(e)}</li>`).join('') || '<li class="mute">Nothing yet.</li>');
  }

  /* ---------- setup ---------- */
  function renderSetup() {
    const S = SNAP.settings, locked = SNAP.buys.length > 0;
    const kv = [['Event', CFG.event], ['Base JC', `${fmt(S.baseJc)} for every team`], ['Quiz to JC', `${S.jcPerPoint} JC per point`],
      ['Quiz', `${SNAP.quiz.count} questions, ${S.quizCount || 'all'} per team, ${Math.round(S.quizSec / 6) / 10} min for the whole quiz`],
      ['Shop', `${SNAP.items.length} items, ${fmt(SNAP.items.reduce((a, i) => a + i.stock, 0))} units in stock`], ['Most per tap', `${CFG.maxPerBuy} packs of one item`]];
    setHTML($('#st-info'), `<div class="tbl" style="padding:14px 16px;margin-bottom:16px"><dl class="kv">${kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl><p class="hint" style="margin-top:12px">The shop list is managed in the Stock tab. Quiz questions are managed in the Quiz tab.</p></div>`);
    const f = $('#f-set'), sig = JSON.stringify(S) + locked;
    if (sig !== setSig && !f.contains(document.activeElement)) {
      setSig = sig; $('#s-base').value = S.baseJc; $('#s-per').value = S.jcPerPoint; $('#s-count').value = S.quizCount; $('#s-sec').value = Math.round(S.quizSec / 6) / 10;
      $$('input,button', f).forEach(x => { x.disabled = locked; });
    }
    setHTML($('#st-danger'), `<div class="danger"><h3 style="margin-bottom:6px">Reset everything</h3><p style="margin-bottom:10px">Deletes every team, quiz answer and purchase, and puts all stock back. The loaded questions, the shop list and the settings are kept. Do this after your rehearsal. It cannot be undone.</p><form id="f-reset" class="toolbar"><input class="in" id="r-in" placeholder="Type RESET to confirm" aria-label="Type RESET to confirm" autocomplete="off"><button class="btn signal" id="r-go" disabled>Reset</button></form></div>`);
  }
  $('#f-set').addEventListener('submit', async e => {
    e.preventDefault();
    await act('settings', { baseJc: Number($('#s-base').value), jcPerPoint: Number($('#s-per').value), quizCount: Number($('#s-count').value), quizSec: Math.round(Number($('#s-sec').value) * 60) }, 'Settings saved');
    setSig = '';
  });
  $('#tab-setup').addEventListener('input', e => { if (e.target.id === 'r-in') $('#r-go').disabled = e.target.value !== 'RESET'; });
  $('#tab-setup').addEventListener('submit', async e => {
    if (e.target.id !== 'f-reset') return; e.preventDefault();
    if (await act('reset', { confirm: $('#r-in').value }, 'Everything reset')) { shownPins.clear(); slips = false; QZ = null; setSig = ''; }
  });

  start().catch(() => { document.body.innerHTML = '<p style="padding:24px">Cannot reach the server.</p>'; });
})();
