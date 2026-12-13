'use strict';
(() => {
  let CFG, CAT = [], catVer = -1, loadingCat = false, SNAP = null, off = 0, es = null, token = store.get('jido_token');
  let tab = 'shop', curView = '', fCat = 'All', armed = null, booted = false, prevCan = null;
  let seenNotice = store.get('jido_notice') || '';
  const qtyOf = {}, busy = new Set();
  const V = { join: $('#v-join'), quiz: $('#v-quiz'), room: $('#v-room') };
  const show = v => { if (v === curView) return; curView = v; for (const k in V) V[k].hidden = k !== v; window.scrollTo(0, 0); if (v === 'room') keepAwake(); };
  const setHTML = (el, html) => { if (el.__h !== html) { el.innerHTML = html; el.__h = html; } };

  const me = () => SNAP.me, st = () => SNAP.state;
  const nowS = () => Date.now() + off;
  const byId = id => CAT.find(i => i.id === id);

  async function keepAwake() { try { if (navigator.wakeLock) await navigator.wakeLock.request('screen'); } catch (e) { /* optional */ } }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && curView === 'room') keepAwake(); });

  /* ---------- boot and connection ---------- */
  async function boot() {
    try { CFG = await api('/api/config'); } catch (e) { document.body.innerHTML = '<p style="padding:24px">Cannot reach the server. Check your connection and reload.</p>'; return; }
    document.title = CFG.event;
    $$('#v-join .evname').forEach(e => { e.textContent = CFG.event.replace(/^JIDO\s*/i, '') || 'Shop'; });
    if (token) connect(); else show('join');
  }
  function connect() {
    if (es) es.close();
    es = new EventSource('/api/events?token=' + encodeURIComponent(token));
    es.onmessage = ev => { SNAP = JSON.parse(ev.data); off = SNAP.now - Date.now(); $('#r-conn').hidden = true; onSnap(); };
    es.onerror = () => {
      $('#r-conn').hidden = false;
      if (es.readyState === 2) { /* server said no: token unknown */
        es = null; token = null; store.del('jido_token'); SNAP = null; curView = ''; show('join');
        $('#j-err').textContent = 'Your session ended. Log in again with your team name and PIN.';
      }
    };
  }
  /* The item list (names, prices, total stock) is fetched when it changes. Live "left" counts arrive with every update. */
  async function loadCatalog() {
    loadingCat = true;
    try { const c = await api('/api/catalog'); CAT = c.items; catVer = c.ver; } catch (e) { /* try again on the next update */ }
    loadingCat = false;
    if (SNAP && curView === 'room') renderRoom();
    if (SNAP && SNAP.ver !== catVer && catVer >= 0) loadCatalog();
  }

  /* ---------- login ---------- */
  $('#f-join').addEventListener('submit', async e => {
    e.preventDefault();
    const err = $('#j-err'), btn = $('#j-go'); err.textContent = ''; btn.disabled = true;
    try {
      const r = await api('/api/login', { name: $('#j-name').value, pin: $('#j-pin').value.trim() });
      token = r.token; store.set('jido_token', token); connect();
    } catch (x) { err.textContent = x.message; } finally { btn.disabled = false; }
  });
  function logout() { store.del('jido_token'); location.reload(); }
  $('#q-out').addEventListener('click', logout); $('#m-out').addEventListener('click', logout);

  /* ---------- which screen? the organiser's stage decides ---------- */
  function onSnap() {
    show(st().stage === 'quiz' ? 'quiz' : 'room');
    if (SNAP.ver !== catVer && !loadingCat) loadCatalog();
    const n = st().notice;
    if (curView !== 'room' && n && String(n.id) !== seenNotice) { seenNotice = String(n.id); store.set('jido_notice', seenNotice); toast(n.text, 'good', 9000); snd.tone(740, .12, .07); }
    if (curView === 'quiz') renderQuiz();
    else { renderRoom(); booted = true; }
  }

  /* ---------- quiz: one paper, one clock for the whole quiz ---------- */
  const pts = n => (Math.round(n * 100) / 100).toLocaleString('en-IN');
  let paper = null, paperLoading = false, cur = 0, local = {}, autoSubmitted = false, submitting = false;
  const saveTimers = {}, failed = new Set(); let saveChain = Promise.resolve();
  const minText = sec => { const m = Math.round(sec / 6) / 10; return `${m} minute${m === 1 ? '' : 's'}`; };
  const hasAns = q => { const r = local[q.id]; return r !== undefined && r !== null && r !== '' && !(Array.isArray(r) && !r.length); };

  function renderQuiz() {
    const m = me(), v = m.quiz, body = $('#q-body');
    $('#q-who').textContent = `${m.name} (${m.tag})`;
    if (v.state === 'running') {
      if (!paper) { if (!paperLoading) loadPaper(); else if (!body.__h) setHTML(body, '<h1>Loading your questions</h1>'); }
      else tickQuiz();
      return;
    }
    paper = null; paperLoading = false; autoSubmitted = false; submitting = false; failed.clear();
    let h;
    if (v.state === 'new') {
      if (!v.count) h = '<h1>The quiz is being prepared</h1><p class="mute">Stay on this page. It will update by itself.</p>';
      else if (v.status === 'idle') h = `<h1>Waiting for the quiz to open</h1><p class="mute">${v.total} questions, ${minText(v.totalSec)} in total. Stay on this page. It will update by itself.</p>${rulesQuiz(v)}`;
      else if (v.status === 'closed') h = '<h1>The quiz has closed</h1><p class="mute">Your team did not take the quiz. Speak to an organiser.</p>';
      else h = `<h1>The quiz is open</h1>${rulesQuiz(v)}<button class="btn primary wide" id="q-start" style="margin-top:16px">Start the quiz</button><p class="err" id="q-err"></p>`;
    } else {
      h = `<h1>Quiz submitted</h1><p class="mute">You answered ${v.answered} of ${v.total} questions. Scores are not shown to teams. Please wait for the organisers.</p>`;
    }
    setHTML(body, h);
  }
  const rulesQuiz = v => `<ul class="rules"><li>${v.total} questions, listed in an order only your team gets.</li><li>One timer of <b>${minText(v.totalSec)}</b> for the whole quiz. It starts when you press Start and cannot be paused.</li><li>Answer in any order and change answers until you submit. Every answer is saved as you go.</li><li>Every question has its own marking, shown with the question.</li><li>Scores are not shown to teams. Your result is turned into JC for the shop by the organisers.</li></ul>`;

  async function loadPaper() {
    paperLoading = true;
    try {
      const p = await api('/api/quiz/paper?token=' + encodeURIComponent(token));
      paper = p; local = Object.assign({}, p.saved); cur = 0; autoSubmitted = false; submitting = false;
      const first = paper.questions.findIndex(q => !hasAns(q)); cur = first < 0 ? 0 : first;
      buildPaper();
    } catch (x) {
      if (x.status === 409) { paperLoading = false; return; }   /* the quiz just ended: the live stream will update the screen */
      setHTML($('#q-body'), `<h1>Could not load your questions</h1><p class="err">${esc(x.message)}</p><p class="mute">Trying again.</p>`);
      setTimeout(() => { paperLoading = false; if (SNAP && curView === 'quiz') renderQuiz(); }, 2000); return;
    }
    paperLoading = false;
  }
  function buildPaper() {
    const body = $('#q-body');
    body.__h = null;
    body.innerHTML = `<div class="qmeta"><span class="chip dark" id="q-prog"></span><span class="qtime num" id="q-time">--:--</span></div>
      <div class="qbar" id="q-bar"><i></i></div><div class="qnav" id="q-nav"></div><div id="q-card"></div>
      <div class="qrow" id="q-ctl"><button class="btn quiet" id="q-prev">Previous</button><button class="btn quiet" id="q-next">Next</button><button class="btn primary" id="q-finish" style="margin-left:auto">Finish and submit</button></div>
      <div class="qconfirm" id="q-confirm" hidden></div><p class="hint" id="q-save" style="margin-top:10px"></p><p class="err" id="q-err"></p>`;
    renderNav(); renderCard(); tickQuiz();
  }
  function renderNav() {
    const n = paper.questions.length, done = paper.questions.filter(hasAns).length;
    $('#q-nav').innerHTML = paper.questions.map((q, i) => `<button class="qn${i === cur ? ' cur' : ''}${hasAns(q) ? ' ans' : ''}" data-go="${i}" aria-label="Question ${i + 1}${hasAns(q) ? ', answered' : ''}">${i + 1}</button>`).join('');
    $('#q-prog').textContent = `Question ${cur + 1} of ${n}  |  answered ${done}`;
    $('#q-prev').disabled = cur === 0; $('#q-next').disabled = cur === n - 1;
  }
  function renderCard() {
    const q = paper.questions[cur], r = local[q.id]; let inp = '';
    if (q.type === 'mcq' || q.type === 'multi') {
      const t = q.type === 'mcq' ? 'radio' : 'checkbox';
      inp = '<div class="opts">' + q.options.map((o, i) => `<label class="opt"><input type="${t}" name="qo" value="${i}"${(q.type === 'mcq' ? r === i : Array.isArray(r) && r.includes(i)) ? ' checked' : ''}><span>${esc(o)}</span></label>`).join('') + '</div>';
      if (q.type === 'mcq') inp += '<button class="btn sm quiet" id="q-clear" style="margin-top:8px">Clear my answer</button>';
    } else if (q.type === 'numeric') inp = `<input class="in" id="q-ans" inputmode="decimal" autocomplete="off" placeholder="Type a number" value="${esc(r || '')}">`;
    else inp = `<input class="in" id="q-ans" maxlength="200" autocomplete="off" placeholder="Type your answer" value="${esc(r || '')}">`;
    $('#q-card').innerHTML = `<div class="qmeta"><span class="chip brass">${pts(q.marks)} mark${q.marks === 1 ? '' : 's'}</span></div><h2 class="qtext">${esc(q.text)}</h2>${q.type === 'multi' ? '<p class="hint" style="margin-bottom:8px">Select all that apply.</p>' : ''}${inp}<p class="hint qscheme">${esc(q.scheme)}</p>`;
  }
  function collect() {
    const q = paper.questions[cur], c = $('#q-card');
    if (q.type === 'mcq') { const x = $('input[name=qo]:checked', c); return x ? +x.value : null; }
    if (q.type === 'multi') { const x = $$('input[name=qo]:checked', c).map(i => +i.value); return x.length ? x : null; }
    const el = $('#q-ans'); return el && el.value.trim() ? el.value : null;
  }
  function pushSave(id) {
    delete saveTimers[id];
    const resp = local[id] === undefined ? null : local[id];
    $('#q-save') && ($('#q-save').textContent = 'Saving...');
    saveChain = saveChain.then(() => api('/api/quiz/answer', { token, qid: id, resp })).then(() => {
      failed.delete(id);
      const e = $('#q-save'); if (e) e.textContent = failed.size ? 'Some answers are not saved yet. Trying again.' : 'All answers saved.';
    }).catch(x => {
      if (x.status === 409) return;   /* time is up or the quiz closed: the live stream will update the screen */
      failed.add(id); const e = $('#q-save'); if (e) e.textContent = 'Could not save. Trying again. Check your connection.';
    });
    return saveChain;
  }
  function setAnswer(delay) {
    const q = paper.questions[cur]; local[q.id] = collect();
    if (local[q.id] === null) delete local[q.id];
    clearTimeout(saveTimers[q.id]); saveTimers[q.id] = setTimeout(() => pushSave(q.id), delay);
    renderNav();
  }
  function flush() {
    for (const id of Object.keys(saveTimers)) { clearTimeout(saveTimers[id]); pushSave(id); }
    return saveChain;
  }
  setInterval(() => { for (const id of [...failed]) pushSave(id); }, 3000);
  function go(i) {
    if (!paper || i < 0 || i >= paper.questions.length || i === cur) return;
    flush(); cur = i; renderNav(); renderCard();
  }
  async function submitQuiz() {
    if (submitting) return; submitting = true;
    $$('#q-body button').forEach(b => { b.disabled = true; });
    try { await flush(); await api('/api/quiz/submit', { token }); }
    catch (x) { submitting = false; const e = $('#q-err'); if (e) e.textContent = x.message; $$('#q-body button').forEach(b => { b.disabled = false; }); }
  }
  function tickQuiz() {
    if (!paper) return;
    const te = $('#q-time'); if (!te) return;
    const r = paper.endsAt - nowS();
    te.textContent = clock(r); te.classList.toggle('hot', r <= 60000);
    $('#q-bar i').style.width = Math.max(0, Math.min(100, r / (paper.totalSec * 1000) * 100)) + '%';
    if (r <= 0 && !autoSubmitted) { autoSubmitted = true; submitQuiz(); }
  }
  setInterval(() => { if (SNAP && curView === 'quiz') tickQuiz(); }, 250);

  const qbody = $('#q-body');
  qbody.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.id === 'q-start') {
      b.disabled = true;
      try { await api('/api/quiz/start', { token }); } catch (x) { const er = $('#q-err'); if (er) er.textContent = x.message; b.disabled = false; }
    } else if (!paper) return;
    else if (b.dataset.go !== undefined) go(+b.dataset.go);
    else if (b.id === 'q-prev') go(cur - 1);
    else if (b.id === 'q-next') go(cur + 1);
    else if (b.id === 'q-clear') { $$('input[name=qo]', $('#q-card')).forEach(i => { i.checked = false; }); setAnswer(0); }
    else if (b.id === 'q-finish') {
      const n = paper.questions.length, done = paper.questions.filter(hasAns).length, left = n - done;
      const c = $('#q-confirm'); c.hidden = false;
      c.innerHTML = `<p><b>Submit your quiz?</b> You answered ${done} of ${n} questions${left ? `, ${left} still empty` : ''}. After you submit, answers cannot be changed.</p><div class="qrow"><button class="btn primary" id="q-yes">Yes, submit</button><button class="btn quiet" id="q-no">Keep working</button></div>`;
    } else if (b.id === 'q-no') $('#q-confirm').hidden = true;
    else if (b.id === 'q-yes') submitQuiz();
  });
  qbody.addEventListener('change', e => { if (paper && e.target.name === 'qo') setAnswer(0); });
  qbody.addEventListener('input', e => { if (paper && e.target.id === 'q-ans') setAnswer(600); });
  qbody.addEventListener('focusout', e => { if (paper && e.target.id === 'q-ans') flush(); });

  /* ---------- the shop ---------- */
  function renderRoom() {
    const m = me(), s = st();
    $('#r-pad').textContent = m.tag;
    $('#r-bal').textContent = fmt(m.balance); $('#r-spent').textContent = fmt(m.spent); $('#r-units').textContent = fmt(m.kit.reduce((a, b) => a + b.n, 0));
    const n = s.notice, nb = $('#r-notice');
    if (n && String(n.id) !== seenNotice) { $('#r-ntext').textContent = n.text; if (nb.hidden) snd.tone(740, .12, .07); nb.hidden = false; } else nb.hidden = true;

    let txt = '', cls = '';
    if (s.stage === 'design') { if (m.cleared) { txt = 'Design round. Your plan is approved, so you can buy now.'; cls = 'open'; } else txt = 'Design round. Plan your robot with these prices and the live stock. Buying opens when the organiser opens the shop or approves your plan.'; }
    else if (s.stage === 'shop') { txt = 'The shop is open. Stock is shared by every team and it can sell out.'; cls = 'open'; }
    else if (s.stage === 'closed') { txt = 'The shop is closed.'; cls = 'stop'; }
    if (s.paused && (s.stage === 'design' || s.stage === 'shop')) { txt = 'The shop is paused by the organiser. Please wait.'; cls = 'stop'; }
    setHTML($('#r-status'), txt ? `<div class="wrap">${esc(txt)}</div>` : ''); $('#r-status').className = 'status ' + cls;
    if (booted && prevCan === false && m.canBuy) { toast('Buying is open for your team', 'good', 5000); snd.win(); }
    prevCan = m.canBuy;

    $('#kit-n').textContent = kitRows().length;
    if (tab === 'shop') renderShop(); else renderKit();
  }
  $('#r-nx').addEventListener('click', () => { seenNotice = String(st().notice.id); store.set('jido_notice', seenNotice); $('#r-notice').hidden = true; });

  let query = '', hideOut = false;
  function renderShop() {
    const m = me(), cats = [...new Set(CAT.map(i => i.cat))];
    if (fCat !== 'All' && !cats.includes(fCat)) fCat = 'All';
    setHTML($('#s-cats'), ['All'].concat(cats).map(c => `<button data-cat="${esc(c)}" aria-pressed="${c === fCat}">${esc(c)}</button>`).join(''));
    if (!CAT.length) { setHTML($('#s-grid'), '<div class="empty">The shop list has not been loaded yet.</div>'); return; }
    const ql = query.trim().toLowerCase();
    let cur = '', html = '', shown = 0;
    CAT.filter(i => (fCat === 'All' || i.cat === fCat) && (!ql || i.name.toLowerCase().includes(ql) || i.cat.toLowerCase().includes(ql))).forEach(it => {
      const left = SNAP.left[it.id] || 0;
      if (hideOut && left <= 0) return;
      shown++;
      if (it.cat !== cur) { cur = it.cat; html += `${html ? '</div>' : ''}<h2 class="sec">${esc(cur)}</h2><div class="shopgrid">`; }
      const own = m.own[it.id] || 0;
      let maxN = Math.min(CFG.maxPerBuy, left); if (it.limit) maxN = Math.min(maxN, it.limit - own);
      const n = Math.max(1, Math.min(qtyOf[it.id] || 1, Math.max(1, maxN))), total = it.price * n;
      let why = '';
      if (left <= 0) why = 'Sold out'; else if (!m.canBuy) why = 'Buying not open'; else if (it.limit && own >= it.limit) why = 'Limit reached'; else if (total > m.balance) why = 'Not enough JC';
      const isArmed = armed && armed.id === it.id && armed.n === n && armed.until > Date.now();
      const label = why || (busy.has(it.id) ? 'Buying...' : isArmed ? `Tap again: buy ${n} for ${fmt(total)} JC` : `Buy ${n > 1 ? n + ' for ' : 'for '}${fmt(total)} JC`);
      const low = left <= Math.max(1, Math.ceil(it.stock * .2)), pct = it.stock ? Math.round(left / it.stock * 100) : 0;
      const sc = left <= 0 ? 'out' : low ? 'low' : '';
      html += `<div class="item${left <= 0 ? ' gone' : ''}" style="--cat:${catColor(it.cat)}">
        <div class="ihd"><span class="price">${fmt(it.price)} JC</span><span class="stk ${sc}">${left <= 0 ? 'Sold out' : `${left} left`}</span></div>
        <h4>${esc(it.name)}</h4>
        <div class="sbar ${sc}" aria-hidden="true"><i style="width:${pct}%"></i></div>
        <p class="hint">${it.qty > 1 ? `${it.qty} pieces per pack. ` : ''}${it.limit ? `Limit ${it.limit} per team. ` : ''}${own ? `You have ${own}.` : ''}</p>
        <div class="buyrow"><button class="btn sm quiet step" data-step="-1" data-id="${it.id}" aria-label="Fewer" ${why ? 'disabled' : ''}>-</button><span class="n">${n}</span><button class="btn sm quiet step" data-step="1" data-id="${it.id}" aria-label="More" ${why ? 'disabled' : ''}>+</button>
          <button class="btn sm go ${isArmed ? 'signal' : 'primary'}" data-buy="${it.id}" ${why || busy.has(it.id) ? 'disabled' : ''}>${esc(label)}</button></div></div>`;
    });
    setHTML($('#s-grid'), shown ? html + '</div>' : '<div class="empty">Nothing matches.</div>');
  }
  $('#s-q').addEventListener('input', e => { query = e.target.value; if (SNAP) renderShop(); });
  $('#s-hide').addEventListener('change', e => { hideOut = e.target.checked; if (SNAP) renderShop(); });
  $('#s-cats').addEventListener('click', e => { const b = e.target.closest('[data-cat]'); if (b) { fCat = b.dataset.cat; renderShop(); } });
  $('#s-grid').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.step) { const id = +b.dataset.id; qtyOf[id] = Math.max(1, Math.min(CFG.maxPerBuy, (qtyOf[id] || 1) + +b.dataset.step)); armed = null; renderShop(); return; }
    if (!b.dataset.buy) return;
    const id = +b.dataset.buy, el = b.closest('.item'), n = +$('.n', el).textContent;
    if (armed && armed.id === id && armed.n === n && armed.until > Date.now()) { doBuy(id, n); return; }
    armed = { id, n, until: Date.now() + 4000 }; renderShop();
    setTimeout(() => { if (armed && armed.until <= Date.now() && curView === 'room') { armed = null; renderShop(); } }, 4100);
  });
  async function doBuy(id, n) {
    const it = byId(id); armed = null; busy.add(id); renderShop();
    try { await api('/api/buy', { token, item: id, n }); snd.bid(); toast(`Bought ${n > 1 ? n + ' x ' : ''}${it.name}`, 'good', 2600); qtyOf[id] = 1; }
    catch (x) { toast(x.message, 'bad', 5000); snd.out(); if (x.status === 401) setTimeout(() => location.reload(), 1500); }
    finally { busy.delete(id); if (SNAP) renderRoom(); }
  }

  /* ---------- my kit ---------- */
  function kitRows() {
    const per = new Map();
    for (const b of me().kit) { const r = per.get(b.item) || { item: b.item, n: 0, total: 0 }; r.n += b.n; r.total += b.total; per.set(b.item, r); }
    return [...per.values()].sort((a, b) => a.item - b.item);
  }
  function renderKit() {
    const m = me(), rows = kitRows(), total = rows.reduce((a, r) => a + r.total, 0);
    const list = rows.length ? `<ul class="kit">${rows.map(r => { const it = byId(r.item) || { name: 'Item', qty: 1 }; const pcs = r.n * it.qty; return `<li><span>${esc(it.name)} <span class="hint">x${pcs}${it.qty > 1 ? ` (${r.n} pack${r.n === 1 ? '' : 's'})` : ''}</span></span><b class="num">${fmt(r.total)} JC</b></li>`; }).join('')}<li><b>Total spent</b><b class="num">${fmt(total)} JC</b></li></ul>` : '<div class="empty">Nothing bought yet. Open the Shop tab.</div>';
    setHTML($('#tab-kit'), `<div class="toolbar noprint"><button class="btn sm" onclick="window.print()">Print kit list</button></div><h2 class="sec" style="margin-top:0">${esc(m.name)} (${esc(m.tag)})</h2><p class="mute" style="margin-bottom:12px">Balance ${fmt(m.balance)} JC. Collect your components from the organisers at handover.</p><h2 class="sec">Bought</h2>${list}`);
  }

  /* ---------- tabs, team dialog ---------- */
  $$('.tabs button').forEach(b => b.addEventListener('click', () => {
    tab = b.dataset.tab;
    $$('.tabs button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
    ['shop', 'kit'].forEach(t => { $('#tab-' + t).hidden = t !== tab; });
    if (SNAP) renderRoom(); window.scrollTo(0, 0);
  }));
  const dlg = $('#dlg-me');
  function sndLabel() { $('#m-snd').textContent = snd.on ? 'Sound is on' : 'Sound is off'; }
  $('#r-me').addEventListener('click', () => {
    const m = me();
    $('#m-body').innerHTML = `<div class="ticket" style="margin-top:0"><div class="pad">${esc(m.tag)}</div><div class="tn">${esc(m.name)}</div><hr><div class="small" style="opacity:.8">Recovery PIN</div><div class="pin">${esc(m.pin)}</div></div><p class="mute">Keep the PIN. It gets you back in on another device.</p><ul class="kit" style="margin-top:10px">${m.adj ? `<li><span>Organiser adjustments</span><b class="num">${m.adj > 0 ? '+' : ''}${fmt(m.adj)}</b></li>` : ''}<li><span>Spent</span><b class="num">-${fmt(m.spent)}</b></li><li><b>Balance</b><b class="num">${fmt(m.balance)} JC</b></li></ul>`;
    sndLabel(); dlg.showModal();
  });
  $('#m-close').addEventListener('click', () => dlg.close());
  $('#m-snd').addEventListener('click', () => { snd.toggle(); sndLabel(); });

  boot();
})();
