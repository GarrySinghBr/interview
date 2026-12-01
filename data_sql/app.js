// SQL Interview Prep: a static app that renders question JSON files and runs SQL in the
// browser with PGlite (real Postgres compiled to WebAssembly). No build step, no backend.
// Data format: see README.md in this folder.

const PGLITE_URL = 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.1/dist/index.js';
const MARKED_URL = 'https://cdn.jsdelivr.net/npm/marked@12.0.2/lib/marked.esm.js';
const DATA_DIR = 'data/';
const STORE_KEY = 'sqlprep:v1';
const IDB_NAME = 'idb://sql-interview-prep';

const TYPE_LABELS = { mcq: 'Multiple choice', multi: 'Multiple choice', short: 'Short answer', sql: 'SQL' };
const TYPE_FILTERS = [['mcq', 'Multiple choice'], ['short', 'Short answer'], ['sql', 'SQL']];
const DIFFS = ['easy', 'medium', 'hard'];

// ---------------------------------------------------------------- state
const app = {
  manifest: null,
  sections: [],          // [{...section, file}]
  byId: new Map(),       // question id -> {q, section}
  filters: { diff: new Set(), type: new Set(), hideDone: false, starOnly: false, search: '' },
  db: null,
  dbReady: false,
  timerTick: null,
};

const store = loadStore();
function loadStore() {
  try { return Object.assign({ q: {}, starred: {}, timers: {}, last: null, track: 'main' }, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); }
  catch { return { q: {}, starred: {}, timers: {}, last: null, track: 'main' }; }
}
let saveTimer = null;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(() => localStorage.setItem(STORE_KEY, JSON.stringify(store)), 150); }
function qs(id) { return store.q[id] || (store.q[id] = {}); }

// ---------------------------------------------------------------- helpers
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let md = (s) => `<p>${esc(s).replace(/\n/g, '<br>')}</p>`;
function h(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }
function isDone(id) { return store.q[id]?.status === 'correct'; }
const isExtra = (q) => q.track === 'extra';
const inTrack = (q) => store.track === 'all' || !isExtra(q);
const trackQs = (s) => s.questions.filter(inTrack);
const allQs = () => app.sections.flatMap((s) => s.questions);

// ---------------------------------------------------------------- boot
init();
async function init() {
  try {
    const { marked } = await import(MARKED_URL);
    marked.setOptions({ gfm: true, breaks: false });
    md = (s) => marked.parse(s || '');
  } catch (e) { console.warn('marked failed to load, using plain text', e); }

  app.manifest = await (await fetch(DATA_DIR + 'manifest.json')).json();
  document.title = app.manifest.title || document.title;
  $('#brand').textContent = app.manifest.title || 'SQL Interview Prep';
  app.sections = await Promise.all(app.manifest.sections.map(async (file) => {
    const s = await (await fetch(DATA_DIR + file)).json();
    s.file = file;
    s.questions.forEach((q) => app.byId.set(q.id, { q, section: s }));
    return s;
  }));

  buildFilters();
  wireChrome();
  route();
  window.addEventListener('hashchange', route);
  initDb();
}

// ---------------------------------------------------------------- database
let dbChain = Promise.resolve();
function withDb(fn) { const p = dbChain.then(fn, fn); dbChain = p.catch(() => {}); return p; }

function setDbStatus(state, label) {
  const el = $('#dbStatus');
  el.className = 'db-status ' + state;
  $('.label', el).textContent = label;
  document.querySelectorAll('[data-needs-db]').forEach((b) => (b.disabled = state !== 'ready'));
}

async function initDb(forceReload = false) {
  app.dbReady = false;
  setDbStatus('', 'Loading database…');
  try {
    const { PGlite } = await import(PGLITE_URL);
    if (!app.db) {
      try { app.db = await PGlite.create(IDB_NAME); }
      catch (e) { console.warn('IndexedDB unavailable, using in-memory database', e); app.db = await PGlite.create(); }
    }
    const db = app.db;
    for (const [key, ds] of Object.entries(app.manifest.datasets)) {
      const want = `${key}:${ds.version}`;
      let have = null;
      if (!forceReload) {
        try { have = (await db.query(`SELECT version FROM _prep_meta WHERE key = $1`, [key])).rows[0]?.version; } catch { /* first run */ }
      }
      if (have !== want) {
        setDbStatus('', `Building “${ds.name}”…`);
        const sql = await (await fetch(DATA_DIR + ds.file)).text();
        await db.exec(sql);
        await db.exec(`CREATE TABLE IF NOT EXISTS _prep_meta (key text PRIMARY KEY, version text)`);
        await db.query(`INSERT INTO _prep_meta VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET version = EXCLUDED.version`, [key, want]);
      }
    }
    app.dbReady = true;
    setDbStatus('ready', 'Postgres ready');
    loadSchema();
  } catch (e) {
    console.error(e);
    setDbStatus('error', 'Database failed to load');
    $('#schemaBody').textContent = 'The in-browser database could not load: ' + e.message;
  }
}

// Every run happens inside a transaction that is rolled back, so nothing can damage the dataset.
async function runSql(sql, setup) {
  if (!app.dbReady) return { error: 'The database is still loading. Give it a few seconds.' };
  return withDb(async () => {
    const db = app.db;
    await db.exec('BEGIN');
    try {
      if (setup) await db.exec(setup);
      const t0 = performance.now();
      const results = await db.exec(sql, { rowMode: 'array' });
      const ms = performance.now() - t0;
      const withCols = results.filter((r) => r.fields && r.fields.length);
      const last = withCols[withCols.length - 1];
      if (!last) return { ms, message: `Statement executed${results.at(-1)?.affectedRows != null ? ` (${results.at(-1).affectedRows} rows affected)` : ''}.` };
      return { ms, fields: last.fields.map((f) => f.name), rows: last.rows };
    } catch (e) {
      return { error: e.message };
    } finally {
      try { await db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
  });
}

async function loadSchema() {
  const r = await runSql(`
    SELECT c.table_name, c.column_name, c.data_type, t.table_type
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
    WHERE c.table_schema = 'public' AND c.table_name <> '_prep_meta'
    ORDER BY t.table_type, c.table_name, c.ordinal_position`);
  if (r.error) { $('#schemaBody').textContent = r.error; return; }
  const counts = {};
  const tables = {};
  for (const [t, col, type, ttype] of r.rows) (tables[t] ||= { ttype, cols: [] }).cols.push([col, type]);
  const cr = await runSql(Object.keys(tables).map((t) => `SELECT '${t}', COUNT(*) FROM ${t}`).join(' UNION ALL '));
  (cr.rows || []).forEach(([t, n]) => (counts[t] = n));
  app.rowCounts = counts;
  document.querySelectorAll('[data-rowcount-short]').forEach((el) => { const n = counts[el.dataset.rowcountShort]; if (n != null) el.textContent = Number(n).toLocaleString(); });
  document.querySelectorAll('[data-rowcount]').forEach((el) => { const n = counts[el.dataset.rowcount]; if (n != null) el.textContent = Number(n).toLocaleString() + ' rows'; });
  $('#schemaBody').innerHTML = `<p><a href="#schema">Open the schema diagram →</a></p>` + Object.entries(tables).map(([t, info]) => `
    <div class="schema-table">
      <h4>${esc(t)}<span>${info.ttype === 'VIEW' ? 'view · ' : ''}${counts[t] != null ? Number(counts[t]).toLocaleString() + ' rows' : ''}</span></h4>
      ${info.cols.map(([c, ty]) => `<div class="schema-col"><span>${esc(c)}</span><span>${esc(ty)}</span></div>`).join('')}
    </div>`).join('') + `<p class="kbd">Tip: every query you run is rolled back afterwards, so experiment freely.</p>`;
}

// ---------------------------------------------------------------- formatting & comparison
function pad(n) { return String(n).padStart(2, '0'); }
function fmtCell(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    if (isNaN(v)) return 'Invalid date';
    const d = `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
    if (!v.getUTCHours() && !v.getUTCMinutes() && !v.getUTCSeconds() && !v.getUTCMilliseconds()) return d;
    return `${d} ${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}`;
  }
  if (Array.isArray(v)) return '{' + v.map((x) => fmtCell(x) ?? 'NULL').join(',') + '}';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
const NUM_RE = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;
function normVal(v) {
  const s = fmtCell(v);
  if (s === null) return { n: null, s: 'NULL' };
  if (NUM_RE.test(s.trim())) return { n: Number(s), s: null };
  return { n: null, s: s.trim() };
}
function valEq(a, b) {
  if (a.n !== null && b.n !== null) return Math.abs(a.n - b.n) <= 0.051 + Math.abs(b.n) * 1e-9;
  if (a.n !== null || b.n !== null) return false;
  return a.s === b.s;
}
function rowKey(r) { return r.map((v) => (v.n !== null ? 'n' + Math.round(v.n) : 's' + v.s)).join('\u0001'); }

function compareResults(user, expected, mode) {
  if (mode === 'columns') {
    const sameCols = user.fields.length === expected.fields.length && user.fields.every((f, i) => f === expected.fields[i]);
    if (!sameCols) return { ok: false, msg: `Expected columns: ${expected.fields.join(', ')}.` };
    if (user.rows.length !== expected.rows.length) return { ok: false, msg: `Expected ${expected.rows.length} rows, got ${user.rows.length}.` };
    return { ok: true, msg: 'Right shape: same columns and row count.' };
  }
  let uRows = user.rows;
  let note = '';
  if (user.fields.length !== expected.fields.length) {
    return { ok: false, msg: `Expected ${expected.fields.length} columns (${expected.fields.join(', ')}), got ${user.fields.length}.` };
  }
  // If the same column names appear in a different order, line them up by name.
  const sameNames = new Set(user.fields).size === user.fields.length && expected.fields.every((f) => user.fields.includes(f));
  if (sameNames && expected.fields.some((f, i) => user.fields[i] !== f)) {
    const idx = expected.fields.map((f) => user.fields.indexOf(f));
    uRows = uRows.map((r) => idx.map((i) => r[i]));
    note = ' (columns in a different order, which is fine)';
  }
  if (uRows.length !== expected.rows.length) {
    return { ok: false, msg: `Expected ${expected.rows.length} rows, got ${uRows.length}. Check your filters, joins (fan-out?) and grouping.` };
  }
  let U = uRows.map((r) => r.map(normVal));
  let E = expected.rows.map((r) => r.map(normVal));
  if (mode !== 'ordered') {
    const sortFn = (a, b) => (rowKey(a) < rowKey(b) ? -1 : rowKey(a) > rowKey(b) ? 1 : 0);
    U = [...U].sort(sortFn); E = [...E].sort(sortFn);
  }
  for (let i = 0; i < E.length; i++) {
    for (let j = 0; j < E[i].length; j++) {
      if (!valEq(U[i][j], E[i][j])) {
        const show = (v) => (v.n !== null ? v.n : v.s);
        const where = mode === 'ordered' ? `row ${i + 1}` : 'a row';
        return { ok: false, msg: `Values differ in ${where}, column “${expected.fields[j]}”: expected ${show(E[i][j])}, got ${show(U[i][j])}.${mode === 'ordered' ? ' Order matters for this question.' : ''}` };
      }
    }
  }
  return { ok: true, msg: `Matches the expected result: ${E.length} row${E.length === 1 ? '' : 's'}${note}.` };
}

function renderTable(res, max = 200) {
  if (res.error) return `<div class="result-error">${esc(res.error)}</div>`;
  if (res.message) return `<div class="result-meta">${esc(res.message)} ${res.ms != null ? `· ${res.ms.toFixed(0)} ms` : ''}</div>`;
  const rows = res.rows.slice(0, max);
  const body = rows.map((r) => '<tr>' + r.map((v) => {
    const s = fmtCell(v);
    if (s === null) return '<td class="null">NULL</td>';
    return `<td class="${typeof v === 'number' || NUM_RE.test(s) ? 'num' : ''}">${esc(s)}</td>`;
  }).join('') + '</tr>').join('');
  return `<div class="result-meta">${res.rows.length.toLocaleString()} row${res.rows.length === 1 ? '' : 's'}${res.rows.length > max ? ` (showing first ${max})` : ''}${res.ms != null ? ` · ${res.ms.toFixed(0)} ms` : ''}</div>
    <div class="table-wrap"><table class="grid"><thead><tr>${res.fields.map((f) => `<th>${esc(f)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
}

// ---------------------------------------------------------------- chrome (sidebar, filters, drawers)
function buildFilters() {
  const df = $('#diffFilters');
  DIFFS.forEach((d) => df.append(chip(d, d[0].toUpperCase() + d.slice(1), app.filters.diff)));
  const tf = $('#typeFilters');
  TYPE_FILTERS.forEach(([k, label]) => tf.append(chip(k, label, app.filters.type)));
  function chip(key, label, set) {
    const b = h(`<button class="chip">${esc(label)}</button>`);
    b.onclick = () => { set.has(key) ? set.delete(key) : set.add(key); b.classList.toggle('on'); rerender(); };
    return b;
  }
}

function paintTrack() {
  const all = allQs();
  const main = all.filter((q) => !isExtra(q)).length;
  const t = $('#trackToggle');
  t.innerHTML = `<button data-t="main" class="${store.track !== 'all' ? 'on' : ''}">Main <span>${main}</span></button><button data-t="all" class="${store.track === 'all' ? 'on' : ''}">Main + Extra <span>${all.length}</span></button>`;
  t.querySelectorAll('button').forEach((b) => (b.onclick = () => { store.track = b.dataset.t; save(); paintTrack(); rerender(); }));
}

function wireTheme() {
  const btn = $('#themeBtn');
  const paint = () => { const dark = document.documentElement.dataset.theme === 'dark'; btn.textContent = dark ? '☀' : '☾'; btn.title = dark ? 'Switch to light mode' : 'Switch to dark mode'; };
  btn.onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('sqlprep:theme', next);
    paint();
  };
  // Follow the system setting until the user picks a theme explicitly.
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    if (localStorage.getItem('sqlprep:theme')) return;
    document.documentElement.dataset.theme = e.matches ? 'dark' : 'light';
    paint();
  });
  paint();
}

function wireChrome() {
  wireTheme();
  paintTrack();
  $('#hideDone').onchange = (e) => { app.filters.hideDone = e.target.checked; rerender(); };
  $('#starOnly').onchange = (e) => { app.filters.starOnly = e.target.checked; rerender(); };
  let st;
  $('#search').oninput = (e) => { clearTimeout(st); st = setTimeout(() => { app.filters.search = e.target.value.trim().toLowerCase(); rerender(); }, 150); };
  $('#menuBtn').onclick = () => $('#sidebar').classList.toggle('open');
  $('#schemaBtn').onclick = openDiagram;
  $('#schemaPeekBtn').onclick = () => {
    if (matchMedia('(min-width: 1200px)').matches && $('.layout').classList.contains('panel-view')) {
      store.panel = store.panel === false; save(); applyPanel();
    } else {
      $('#schemaDrawer').hidden = !$('#schemaDrawer').hidden;
    }
  };
  $('#overlayPageLink').onclick = () => { $('#diagramOverlay').hidden = true; };
  $('#diagramOverlay').addEventListener('click', (e) => { if (e.target.id === 'diagramOverlay') e.target.hidden = true; });
  document.addEventListener('focusin', (e) => { if (e.target.matches?.('textarea.editor')) app.lastEditor = e.target; });
  renderPanel();
  $('#scratchBtn').onclick = () => { location.hash = '#scratch'; };
  document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => ($('#' + b.dataset.close).hidden = true)));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('#schemaDrawer').hidden = true; $('#diagramOverlay').hidden = true; } });
  $('#resetProgress').onclick = () => {
    if (!confirm('Clear all saved answers, progress and stars in this browser?')) return;
    store.q = {}; store.starred = {}; store.timers = {}; save(); rerender();
  };
  $('#resetDb').onclick = () => initDb(true);
}

function renderNav(activeId) {
  const nav = $('#sectionNav');
  nav.innerHTML = '';
  nav.append(h(`<a class="nav-item ${!activeId ? 'active' : ''}" href="#">Overview</a>`));
  let group = null;
  for (const s of app.sections) {
    if (!trackQs(s).length) continue;
    if (s.level !== group) { group = s.level; nav.append(h(`<div class="nav-group">${esc(group || '')}</div>`)); }
    const done = trackQs(s).filter((q) => isDone(q.id)).length;
    const total = trackQs(s).length;
    nav.append(h(`<a class="nav-item ${s.id === activeId ? 'active' : ''} ${done === total ? 'complete' : ''}" href="#s/${s.id}">
      <span>${esc(s.title)}</span><span class="count">${done}/${total}</span></a>`));
  }
  const all = allQs().filter(inTrack).map((q) => q.id);
  const done = all.filter(isDone).length;
  $('#progressLabel').textContent = store.track === 'all' ? 'Progress (all)' : 'Progress (main set)';
  $('#progressText').textContent = `${done} / ${all.length}`;
  $('#progressFill').style.width = (all.length ? (100 * done) / all.length : 0) + '%';
}

function passesFilters(q) {
  const f = app.filters;
  const type = q.type === 'multi' ? 'mcq' : q.type;
  if (!inTrack(q)) return false;
  if (f.diff.size && !f.diff.has(q.difficulty)) return false;
  if (f.type.size && !f.type.has(type)) return false;
  if (f.hideDone && isDone(q.id)) return false;
  if (f.starOnly && !store.starred[q.id]) return false;
  if (f.search) {
    const hay = [q.id, q.prompt, (q.tags || []).join(' '), q.type, (q.choices || []).join(' ')].join(' ').toLowerCase();
    if (!hay.includes(f.search)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- routing
function route() {
  $('#sidebar').classList.remove('open');
  clearInterval(app.timerTick);
  const hash = decodeURIComponent(location.hash.slice(1));
  const main = $('#main');
  main.innerHTML = '';
  if (app.filters.search) { $('.layout').classList.add('panel-view'); applyPanel(); renderSearch(main); renderNav(null); return; }
  main.classList.toggle('wide', hash === 'schema');
  $('.layout').classList.toggle('panel-view', hash !== 'schema' && (hash === 'scratch' || !!app.filters.search || /^s\//.test(hash)));
  applyPanel();
  if (hash === 'scratch') { renderScratch(main); renderNav(null); return; }
  if (hash === 'schema') { renderSchemaPage(main); renderNav(null); return; }
  const m = hash.match(/^s\/([^/]+)(?:\/(.+))?$/);
  const section = m && app.sections.find((s) => s.id === m[1]);
  if (section) {
    store.last = section.id; save();
    renderSection(main, section);
    renderNav(section.id);
    if (m[2]) requestAnimationFrame(() => document.getElementById('q-' + m[2])?.scrollIntoView({ behavior: 'smooth' }));
    else window.scrollTo(0, 0);
  } else {
    renderHome(main);
    renderNav(null);
  }
}
function rerender() {
  const y = window.scrollY;
  route();
  window.scrollTo(0, y);
}

// ---------------------------------------------------------------- views
function renderHome(main) {
  const tq = allQs().filter(inTrack);
  const total = tq.length;
  const done = tq.filter((q) => isDone(q.id)).length;
  const last = app.sections.find((s) => s.id === store.last);
  main.append(h(`<section class="hero">
    <div class="eyebrow">Personal interview prep</div>
    <h1>${esc(app.manifest.title)}</h1>
    <p>${esc(app.manifest.description || '')}</p>
    <p>Start with the <strong>Main set</strong> (${allQs().filter((q) => !isExtra(q)).length} questions): what the interview is most likely to test. The other ${allQs().filter(isExtra).length} are <em>Extra</em> for spare time; switch with the toggle in the sidebar. SQL runs against a Shopify-style Postgres dataset right in your browser, and progress is saved on this device.</p>
    <div class="actions" style="margin-top:18px">
      ${last ? `<a class="btn primary" href="#s/${last.id}">Continue: ${esc(last.title)}</a>` : `<a class="btn primary" href="#s/${app.sections[0].id}">Start with the basics</a>`}
      <a class="btn" href="#s/${(app.sections.find((s) => s.mode === 'mock') || app.sections.at(-1)).id}">Try a timed mock</a>
      <span class="kbd">${done} of ${total} solved</span>
    </div>
  </section>`));
  const plan = app.manifest.plan;
  if (plan) {
    main.append(h(`<div><h2 class="home-h2">${esc(plan.title)}</h2><p class="section-summary">${esc(plan.description || '')}</p></div>`));
    const pg = h('<div class="plan-grid"></div>');
    plan.days.forEach((day, i) => {
      const secs = day.sections.map((id) => app.sections.find((s) => s.id === id)).filter(Boolean);
      const qsDay = secs.flatMap((s) => s.questions.filter((q) => !isExtra(q)));
      const d = qsDay.filter((q) => isDone(q.id)).length;
      const nextSec = secs.find((s) => s.questions.some((q) => !isExtra(q) && !isDone(q.id))) || secs[0];
      const card = h(`<a class="home-card plan-card" href="#s/${nextSec.id}">
        <div class="level">Day ${i + 1}</div>
        <h3>${esc(day.title.replace(/^Day \d+:\s*/, ''))}</h3>
        <p>${esc(day.note || '')}</p>
        <p class="plan-secs">${secs.map((s) => esc(s.title.replace(/^\d+\.\s*/, ''))).join(' · ')}</p>
        <div class="progress-label"><span>${d} / ${qsDay.length} main questions</span><span>${d === qsDay.length ? 'Done ✓' : 'Continue →'}</span></div>
        <div class="bar"><div class="bar-fill" style="width:${(100 * d) / qsDay.length}%"></div></div>
      </a>`);
      pg.append(card);
    });
    main.append(pg);
  }
  main.append(h(`<h2 class="home-h2">All sections</h2>`));
  const grid = h('<div class="home-grid"></div>');
  for (const s of app.sections) {
    const sq = trackQs(s);
    const extraOnly = !sq.length;
    const d = (extraOnly ? s.questions : sq).filter((q) => isDone(q.id)).length;
    const pct = (100 * d) / (extraOnly ? s.questions.length : sq.length);
    const nMain = s.questions.filter((q) => !isExtra(q)).length, nExtra = s.questions.length - nMain;
    grid.append(h(`<a class="home-card ${extraOnly ? 'muted' : ''}" href="#s/${s.id}">
      <div class="level">${esc(s.level || '')}${s.mode === 'mock' ? ` · ${s.timeLimitMin} min` : ''}${extraOnly ? ' · extra only' : ''}</div>
      <h3>${esc(s.title)}</h3>
      <p>${esc(s.summary || '')}</p>
      <div class="progress-label"><span>${d} / ${extraOnly ? s.questions.length : sq.length}${store.track === 'all' ? '' : ' main'}</span><span>${nMain} main · ${nExtra} extra</span></div>
      <div class="bar"><div class="bar-fill" style="width:${pct}%"></div></div>
    </a>`));
  }
  main.append(grid);
}

function renderSection(main, s) {
  const head = h(`<div><div class="section-top"><div class="eyebrow">${esc(s.level || '')}</div>
    <button class="link-btn" title="Clear answers and progress for every question in this section">↺ Reset section</button></div>
    <h1 class="section-title">${esc(s.title)}</h1><p class="section-summary">${esc(s.summary || '')}</p></div>`);
  $('.section-top button', head).onclick = () => {
    if (!confirm(`Reset “${s.title}”? This clears your answers and progress for its ${s.questions.length} questions${s.mode === 'mock' ? ' and the timer' : ''}. Stars are kept.`)) return;
    s.questions.forEach((q) => delete store.q[q.id]);
    delete store.timers[s.id];
    save(); rerender();
  };
  main.append(head);
  if (s.mode === 'mock') main.append(renderTimer(s));
  if (s.lesson) {
    const det = h(`<details class="lesson" ${qs('lesson:' + s.id).closed ? '' : 'open'}><summary>Lesson notes</summary><div class="md">${md(s.lesson)}</div></details>`);
    det.addEventListener('toggle', () => { store.q['lesson:' + s.id] = { closed: !det.open }; save(); });
    main.append(det);
  }
  const hiddenExtra = store.track !== 'all' ? s.questions.filter(isExtra).length : 0;
  if (hiddenExtra) {
    const note = h(`<div class="track-note">Showing the <strong>${trackQs(s).length} main</strong> questions in this section. ${hiddenExtra} extra hidden. <button class="link-btn">Show extra too</button></div>`);
    $('button', note).onclick = () => { store.track = 'all'; save(); paintTrack(); rerender(); };
    main.append(note);
  }
  const qsList = s.questions.filter(passesFilters);
  if (!qsList.length) main.append(h(`<div class="empty">No questions match the current filters.</div>`));
  qsList.forEach((q) => main.append(renderCard(q)));
  const i = app.sections.indexOf(s);
  const prev = app.sections[i - 1], next = app.sections[i + 1];
  main.append(h(`<div class="next-section">
    ${prev ? `<a class="btn" href="#s/${prev.id}">← ${esc(prev.title)}</a>` : '<span></span>'}
    ${next ? `<a class="btn primary" href="#s/${next.id}">${esc(next.title)} →</a>` : ''}
  </div>`));
}

function renderSearch(main) {
  main.append(h(`<div><div class="eyebrow">Search</div><h1 class="section-title">“${esc(app.filters.search)}”</h1></div>`));
  let n = 0;
  for (const s of app.sections) {
    const list = s.questions.filter(passesFilters);
    if (!list.length) continue;
    main.append(h(`<h3>${esc(s.title)}</h3>`));
    list.forEach((q) => { main.append(renderCard(q)); n++; });
  }
  if (!n) main.append(h(`<div class="empty">No questions found.</div>`));
}

function renderScratch(main) {
  main.append(h(`<div><div class="eyebrow">Free practice</div><h1 class="section-title">Scratchpad</h1>
    <p class="section-summary">Run any SQL against the practice dataset. Open <strong>Schema</strong> to see tables. Changes are rolled back after each run.</p></div>`));
  const card = h(`<div class="card"></div>`);
  const ed = editor(store.scratch || "-- Try: orient yourself\nSELECT 'orders' AS tbl, COUNT(*) FROM orders\nUNION ALL SELECT 'customers', COUNT(*) FROM customers;", (v) => { store.scratch = v; save(); });
  const out = h('<div class="result"></div>');
  const run = h(`<button class="btn primary" data-needs-db ${app.dbReady ? '' : 'disabled'}>Run</button>`);
  run.onclick = async () => { out.innerHTML = '<div class="result-meta">Running…</div>'; out.innerHTML = renderTable(await runSql(ed.value)); };
  ed.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); run.click(); } });
  const actions = h(`<div class="actions"></div>`);
  actions.append(run, h(`<span class="kbd">Ctrl/⌘ + Enter</span>`));
  card.append(ed, actions, out);
  main.append(card);
}

// ---------------------------------------------------------------- timer (mock interviews)
function fmtTime(sec) { sec = Math.max(0, Math.round(sec)); return `${pad(Math.floor(sec / 60))}:${pad(sec % 60)}`; }
function renderTimer(s) {
  const limit = (s.timeLimitMin || 35) * 60;
  const t = store.timers[s.id] || (store.timers[s.id] = { remaining: limit, endsAt: null });
  const el = h(`<div class="timer"><span class="label">Mock interview</span><span class="time"></span><span class="spacer"></span>
    <button class="btn" data-act="toggle"></button><button class="btn" data-act="reset">Reset</button></div>`);
  const timeEl = $('.time', el), toggle = $('[data-act=toggle]', el);
  const remaining = () => (t.endsAt ? (t.endsAt - Date.now()) / 1000 : t.remaining);
  const paint = () => {
    const r = remaining();
    timeEl.textContent = r <= 0 ? "Time's up" : fmtTime(r);
    timeEl.classList.toggle('low', r < 5 * 60);
    toggle.textContent = t.endsAt ? 'Pause' : (t.remaining < limit ? 'Resume' : 'Start');
    if (r <= 0 && t.endsAt) { t.endsAt = null; t.remaining = 0; save(); }
  };
  toggle.onclick = () => {
    if (t.endsAt) { t.remaining = remaining(); t.endsAt = null; }
    else if (t.remaining > 0) t.endsAt = Date.now() + t.remaining * 1000;
    save(); paint();
  };
  $('[data-act=reset]', el).onclick = () => { t.remaining = limit; t.endsAt = null; save(); paint(); };
  paint();
  app.timerTick = setInterval(paint, 500);
  return el;
}

// ---------------------------------------------------------------- question cards
function setStatus(card, q, status) {
  qs(q.id).status = status; save();
  card.classList.remove('status-correct', 'status-wrong', 'status-seen');
  if (status) card.classList.add('status-' + (status === 'review' ? 'seen' : status));
  const m = decodeURIComponent(location.hash.slice(1)).match(/^s\/([^/]+)/);
  renderNav(m ? m[1] : null);
}

function renderCard(q) {
  const st = store.q[q.id]?.status;
  const card = h(`<article class="card ${st ? 'status-' + (st === 'review' ? 'seen' : st) : ''}" id="q-${esc(q.id)}">
    <div class="card-head">
      <span class="qid">${esc(q.id)}</span>
      <span class="badge ${esc(q.difficulty)}">${esc(q.difficulty)}</span>
      <span class="badge type">${esc(TYPE_LABELS[q.type] || q.type)}</span>
      ${isExtra(q) ? '<span class="badge extra">extra</span>' : ''}
      ${(q.tags || []).slice(0, 3).map((t) => `<span class="badge">${esc(t)}</span>`).join('')}
      <button class="q-reset" title="Clear your answer and progress for this question">↺ Reset</button>
      <button class="star ${store.starred[q.id] ? 'on' : ''}" title="Star for review">${store.starred[q.id] ? '★' : '☆'}</button>
    </div>
    <div class="prompt md">${md(q.prompt)}</div>
  </article>`);
  $('.q-reset', card).onclick = () => {
    delete store.q[q.id]; save();
    const fresh = renderCard(q);
    card.replaceWith(fresh);
    const m = decodeURIComponent(location.hash.slice(1)).match(/^s\/([^/]+)/);
    renderNav(m ? m[1] : null);
  };
  const star = $('.star', card);
  star.onclick = () => {
    store.starred[q.id] = !store.starred[q.id]; if (!store.starred[q.id]) delete store.starred[q.id]; save();
    star.classList.toggle('on'); star.textContent = store.starred[q.id] ? '★' : '☆';
  };
  if (q.type === 'mcq' || q.type === 'multi') renderChoice(card, q);
  else if (q.type === 'short') renderShort(card, q);
  else if (q.type === 'sql') renderSqlQ(card, q);
  return card;
}

function renderChoice(card, q) {
  const multi = q.type === 'multi';
  const answer = new Set(Array.isArray(q.answer) ? q.answer : [q.answer]);
  const saved = new Set(qs(q.id).choice || []);
  const box = h('<div class="choices"></div>');
  q.choices.forEach((c, i) => {
    const lab = h(`<label class="choice"><input type="${multi ? 'checkbox' : 'radio'}" name="c-${esc(q.id)}" value="${i}" ${saved.has(i) ? 'checked' : ''}><div class="md">${md(c)}</div></label>`);
    box.append(lab);
  });
  const fb = h('<div></div>');
  const check = h(`<button class="btn primary">Check</button>`);
  const reveal = h(`<button class="btn ghost">Show answer</button>`);
  const actions = h('<div class="actions"></div>');
  actions.append(check, reveal);
  card.append(box, actions, fb);

  const showResult = (picked, revealOnly) => {
    box.querySelectorAll('.choice').forEach((lab, i) => {
      lab.classList.remove('correct', 'incorrect');
      if (answer.has(i)) lab.classList.add('correct');
      else if (picked.has(i)) lab.classList.add('incorrect');
    });
    const ok = picked.size === answer.size && [...picked].every((i) => answer.has(i));
    fb.innerHTML = `<div class="feedback ${revealOnly ? 'info' : ok ? 'ok' : 'bad'}"><span class="label">${revealOnly ? 'Answer' : ok ? 'Correct' : 'Not quite'}</span><div class="md">${md(q.explanation || '')}</div></div>`;
    return ok;
  };
  check.onclick = () => {
    const picked = new Set([...box.querySelectorAll('input:checked')].map((i) => Number(i.value)));
    if (!picked.size) { fb.innerHTML = `<div class="feedback info">Pick an answer first.</div>`; return; }
    qs(q.id).choice = [...picked];
    const ok = showResult(picked, false);
    setStatus(card, q, ok ? 'correct' : 'wrong');
  };
  reveal.onclick = () => showResult(new Set(), true);
  if (store.q[q.id]?.status && saved.size) showResult(saved, false);
}

function renderShort(card, q) {
  const notes = h(`<textarea class="notes" placeholder="Write or say your answer first (saved on this device)…"></textarea>`);
  notes.value = qs(q.id).notes || '';
  notes.oninput = () => { qs(q.id).notes = notes.value; save(); };
  const reveal = h(`<button class="btn primary">Reveal model answer</button>`);
  const out = h('<div></div>');
  const actions = h('<div class="actions"></div>');
  actions.append(reveal);
  card.append(notes, actions, out);
  const show = () => {
    reveal.remove();
    out.innerHTML = `<div class="answer-box"><span class="label">Model answer</span><div class="md">${md(q.answer)}</div>${q.explanation ? `<div class="md" style="margin-top:8px">${md(q.explanation)}</div>` : ''}</div>`;
    const grade = h(`<div class="actions" style="margin-top:12px"><button class="btn" data-g="correct">I had this</button><button class="btn ghost" data-g="review">Review again later</button></div>`);
    grade.querySelectorAll('button').forEach((b) => (b.onclick = () => setStatus(card, q, b.dataset.g)));
    out.append(grade);
  };
  reveal.onclick = show;
  if (store.q[q.id]?.status) show();
}

function editor(value, onChange) {
  const ed = h(`<textarea class="editor" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>`);
  ed.value = value;
  const fit = () => { ed.style.height = 'auto'; ed.style.height = Math.min(520, Math.max(130, ed.scrollHeight + 4)) + 'px'; };
  ed.addEventListener('input', () => { onChange(ed.value); fit(); });
  ed.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const { selectionStart: a, selectionEnd: b } = ed;
      ed.value = ed.value.slice(0, a) + '  ' + ed.value.slice(b);
      ed.selectionStart = ed.selectionEnd = a + 2;
      onChange(ed.value);
    }
  });
  requestAnimationFrame(fit);
  return ed;
}

function renderSqlQ(card, q) {
  const state = qs(q.id);
  const ed = editor(state.sql ?? (q.starter || '-- Your query here\n'), (v) => { state.sql = v; save(); });
  const out = h('<div class="result"></div>');
  const fb = h('<div></div>');
  const hintsBox = h('<div></div>');
  const solBox = h('<div></div>');
  const dis = app.dbReady ? '' : 'disabled';
  const run = h(`<button class="btn" data-needs-db ${dis}>Run</button>`);
  const check = h(`<button class="btn primary" data-needs-db ${dis}>Check answer</button>`);
  const hint = h(`<button class="btn ghost">Hint</button>`);
  const sol = h(`<button class="btn ghost">Solution</button>`);
  const actions = h('<div class="actions"></div>');
  if (q.check === 'manual') check.remove();
  actions.append(run);
  if (q.check !== 'manual') actions.append(check);
  if (q.hints?.length) actions.append(hint);
  actions.append(sol, h('<span class="spacer"></span>'), h(`<span class="kbd">⌘/Ctrl+Enter run · ⇧ to check</span>`));
  card.append(ed, actions, hintsBox, fb, out, solBox);

  let shownHints = state.hints || 0;
  const paintHints = () => {
    hintsBox.innerHTML = (q.hints || []).slice(0, shownHints).map((x, i) => `<div class="hint md"><strong>Hint ${i + 1}.</strong> ${md(x)}</div>`).join('');
    if (q.hints?.length) hint.textContent = shownHints >= q.hints.length ? 'No more hints' : `Hint (${shownHints + 1}/${q.hints.length})`;
    hint.disabled = shownHints >= (q.hints?.length || 0);
  };
  paintHints();
  hint.onclick = () => { shownHints++; state.hints = shownHints; save(); paintHints(); };

  run.onclick = async () => {
    fb.innerHTML = '';
    out.innerHTML = '<div class="result-meta">Running…</div>';
    out.innerHTML = renderTable(await runSql(ed.value, q.setup));
  };
  check.onclick = async () => {
    out.innerHTML = '<div class="result-meta">Checking…</div>';
    const user = await runSql(ed.value, q.setup);
    out.innerHTML = renderTable(user);
    if (user.error || !user.fields) { fb.innerHTML = `<div class="feedback bad"><span class="label">Not yet</span>${user.error ? 'Your query has an error (see below).' : 'Your query did not return any columns.'}</div>`; setStatus(card, q, 'wrong'); return; }
    const exp = await runSql(q.solution, q.setup);
    if (exp.error) { fb.innerHTML = `<div class="feedback info">The reference solution failed to run: ${esc(exp.error)}</div>`; return; }
    const r = compareResults(user, exp, q.check || 'unordered');
    fb.innerHTML = `<div class="feedback ${r.ok ? 'ok' : 'bad'}"><span class="label">${r.ok ? 'Correct' : 'Not yet'}</span>${esc(r.msg)}${r.ok ? '' : ' <a href="#" data-exp>Show expected output</a>'}</div>`;
    const a = fb.querySelector('[data-exp]');
    if (a) a.onclick = (e) => { e.preventDefault(); a.replaceWith(h(`<div style="margin-top:10px">${renderTable(exp, 50)}</div>`)); };
    setStatus(card, q, r.ok ? 'correct' : 'wrong');
    if (r.ok) showSolution(false);
  };
  ed.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); (e.shiftKey ? check : run).click(); }
  });

  function showSolution(toggle = true) {
    if (toggle && solBox.innerHTML) { solBox.innerHTML = ''; sol.textContent = 'Solution'; return; }
    sol.textContent = 'Hide solution';
    solBox.innerHTML = `<div class="answer-box"><span class="label">Reference solution</span><div class="md"><pre><code>${esc(q.solution)}</code></pre></div><div class="md">${md(q.explanation || '')}</div>
      <div class="actions" style="margin-top:10px"><button class="btn" data-load>Load into editor</button></div></div>`;
    solBox.querySelector('[data-load]').onclick = () => { ed.value = q.solution; state.sql = q.solution; save(); ed.dispatchEvent(new Event('input')); };
  }
  sol.onclick = () => showSolution(true);
}

// ---------------------------------------------------------------- schema diagram
function renderSchemaPage(main) {
  const [key, ds] = Object.entries(app.manifest.datasets)[0];
  const dg = ds.diagram;
  main.append(h(`<div><div class="eyebrow">Dataset</div><h1 class="section-title">Schema: ${esc(ds.name)}</h1>
    <p class="section-summary">${esc(ds.description || '')}</p></div>`));
  if (!dg) { main.append(h(`<div class="empty">No diagram defined for this dataset.</div>`)); return; }
  main.append(h(`<div class="schema-legend"><span><b class="k pk">PK</b> primary key</span><span><b class="k fk">FK</b> foreign key</span>
    <span><svg width="34" height="10"><line x1="2" y1="5" x2="26" y2="5" class="edge-line"/><circle cx="3" cy="5" r="2.5" class="edge-dot"/><path d="M26,1 L32,5 L26,9 z" class="edge-head"/></svg> FK → the key it references</span>
    <span>Hover a table to highlight its joins. Hover a column for notes.</span></div>`));
  main.append(h(`<div class="diagram-wrap">${diagramSvg(dg)}</div>`));
  wireDiagram($('.diagram-wrap svg', main), (t) => document.getElementById('tbl-' + t)?.scrollIntoView({ behavior: 'smooth' }));
  main.append(h(`<h2 class="home-h2">Tables</h2>`));
  const grid = h('<div class="tbl-grid"></div>');
  for (const t of dg.tables) {
    const n = app.rowCounts?.[t.name];
    grid.append(h(`<div class="card tbl-card" id="tbl-${esc(t.name)}">
      <div class="tbl-head"><code>${esc(t.name)}</code>${t.view ? '<span class="badge">view</span>' : ''}<span class="kbd" data-rowcount="${esc(t.name)}">${n != null ? Number(n).toLocaleString() + ' rows' : ''}</span></div>
      <p class="tbl-grain">${esc(t.grain || '')}</p>
      <table class="tbl-cols">${t.columns.map((c) => `<tr><td><code>${esc(c.name)}</code>${c.key ? ` <b class="k ${c.key}">${c.key.toUpperCase()}</b>` : ''}</td>
        <td class="ty">${esc(c.type)}</td><td class="nt">${c.ref ? `→ <code>${esc(c.ref)}</code> ` : ''}${esc(c.note || '')}</td></tr>`).join('')}</table>
    </div>`));
  }
  main.append(grid);
  main.append(h(`<p class="kbd" style="margin-top:20px">In CoderPad you'll usually get the table list in a side panel. Practise reading it: say each table's grain and how it joins before writing SQL.</p>`));
}

function diagramSvg(dg) {
  const W = 240, HEAD = 36, ROW = 24;
  const T = Object.fromEntries(dg.tables.map((t) => [t.name, t]));
  const height = (t) => HEAD + t.columns.length * ROW;
  const maxX = Math.max(...dg.tables.map((t) => t.x + W)) + 20;
  const maxY = Math.max(...dg.tables.map((t) => t.y + height(t))) + 20;
  const colY = (t, name) => t.y + HEAD + Math.max(0, t.columns.findIndex((c) => c.name === name)) * ROW + ROW / 2;
  let edges = '', channel = 0;
  for (const t of dg.tables) {
    for (const c of t.columns) {
      if (!c.ref) continue;
      const [rt, rc] = c.ref.split('.');
      const d = T[rt]; if (!d) continue;
      const sy = colY(t, c.name), dy = colY(d, rc);
      const gap = Math.round((d.x - t.x) / (W + 50));
      let path, ex, ey = dy, dir;
      if (gap === 0) { // same column: loop out on the left
        const lx = t.x - 14;
        path = `M${t.x},${sy} C${lx - 10},${sy} ${lx - 10},${dy} ${d.x - 7},${dy}`; ex = d.x; dir = 1;
      } else if (Math.abs(gap) === 1) { // neighbours: smooth curve between facing edges
        const x1 = gap > 0 ? t.x + W : t.x, x2 = gap > 0 ? d.x : d.x + W, mid = (x1 + x2) / 2;
        dir = gap > 0 ? 1 : -1;
        path = `M${x1},${sy} C${mid},${sy} ${mid},${dy} ${x2 - 7 * dir},${dy}`; ex = x2;
      } else { // far apart: route through the channel above the tables
        const cy = 10 + (channel++ % 4) * 6;
        const x1 = gap > 0 ? t.x + W : t.x, x2 = gap > 0 ? d.x : d.x + W;
        dir = gap > 0 ? 1 : -1;
        const ox = x1 + 12 * dir, ix = x2 - 14 * dir;
        path = `M${x1},${sy} L${ox},${sy} L${ox},${cy} L${ix},${cy} L${ix},${dy} L${x2 - 7 * dir},${dy}`; ex = x2;
      }
      const head = dir > 0 ? `M${ex - 7},${ey - 4} L${ex},${ey} L${ex - 7},${ey + 4} z` : `M${ex + 7},${ey - 4} L${ex},${ey} L${ex + 7},${ey + 4} z`;
      const sx = path.match(/^M([\d.-]+),/)[1];
      edges += `<g class="edge" data-a="${esc(t.name)}" data-b="${esc(rt)}"><title>${esc(t.name)}.${esc(c.name)} → ${esc(c.ref)}</title>
        <path d="${path}" class="edge-line"/><circle cx="${sx}" cy="${sy}" r="3" class="edge-dot"/><path d="${head}" class="edge-head"/></g>`;
    }
  }
  const boxes = dg.tables.map((t) => `
    <g class="tbl ${t.view ? 'view' : ''}" data-t="${esc(t.name)}" transform="translate(${t.x},${t.y})">
      <title>${esc(t.name)}: ${esc(t.grain || '')}</title>
      <rect class="tbl-box" width="${W}" height="${height(t)}" rx="8"/>
      <path class="tbl-headbg" d="M0,8 a8,8 0 0 1 8,-8 h${W - 16} a8,8 0 0 1 8,8 v${HEAD - 8} h-${W} z"/>
      <text class="tbl-name" x="14" y="23">${esc(t.name)}${t.view ? ' (view)' : ''}</text>
      ${t.columns.map((c, i) => `<g class="col" transform="translate(0,${HEAD + i * ROW})"><title>${esc(c.name)} ${esc(c.type)}${c.ref ? ' → ' + esc(c.ref) : ''}${c.note ? '\n' + esc(c.note) : ''}</title>
        ${i ? `<line x1="10" x2="${W - 10}" y1="0" y2="0" class="col-sep"/>` : ''}
        <rect width="${W}" height="${ROW}" fill="transparent"/>
        ${c.key ? `<text class="col-key ${c.key}" x="12" y="16">${c.key.toUpperCase()}</text>` : ''}
        <text class="col-name ${c.note ? 'has-note' : ''}" x="38" y="16">${esc(c.name)}</text>
        <text class="col-type" x="${W - 12}" y="16" text-anchor="end">${esc(c.type)}</text></g>`).join('')}
    </g>`).join('');
  return `<svg viewBox="0 0 ${maxX} ${maxY}" class="diagram" role="img" aria-label="Schema diagram">${edges}${boxes}</svg>`;
}

function wireDiagram(svg, onClick) {
  svg.querySelectorAll('g.tbl').forEach((g) => {
    const t = g.dataset.t;
    g.addEventListener('mouseenter', () => svg.querySelectorAll(`.edge[data-a="${t}"], .edge[data-b="${t}"]`).forEach((e) => e.classList.add('hl')));
    g.addEventListener('mouseleave', () => svg.querySelectorAll('.edge.hl').forEach((e) => e.classList.remove('hl')));
    if (onClick) g.addEventListener('click', () => onClick(t));
  });
}

function datasetDiagram() { return Object.values(app.manifest.datasets).find((d) => d.diagram)?.diagram; }

function openDiagram() {
  const dg = datasetDiagram();
  const body = $('#overlayBody');
  body.innerHTML = dg ? diagramSvg(dg) : 'No diagram defined.';
  if (dg) wireDiagram($('svg', body));
  $('#diagramOverlay').hidden = false;
}

// ---------------------------------------------------------------- schema side panel (next to questions)
function applyPanel() {
  const on = store.panel !== false;
  $('.layout').classList.toggle('panel-on', on);
  $('#schemaPeekBtn').classList.toggle('active', on && $('.layout').classList.contains('panel-view'));
}

function insertIntoEditor(text) {
  const ed = app.lastEditor && document.body.contains(app.lastEditor) ? app.lastEditor : document.querySelector('textarea.editor');
  if (!ed) return;
  const a = ed.selectionStart ?? ed.value.length, b = ed.selectionEnd ?? a;
  const before = ed.value.slice(0, a);
  const pad = before && !/[\s(,.]$/.test(before) ? ' ' : '';
  ed.value = before + pad + text + ed.value.slice(b);
  ed.focus();
  ed.selectionStart = ed.selectionEnd = a + pad.length + text.length;
  ed.dispatchEvent(new Event('input'));
}

function renderPanel() {
  const panel = $('#schemaPanel');
  const dg = datasetDiagram();
  if (!dg) { panel.innerHTML = ''; return; }
  panel.innerHTML = `
    <div class="panel-head"><h3>Schema</h3>
      <div><button class="btn ghost" data-act="diagram" title="Open the full diagram">⤢ Diagram</button><button class="icon-btn" data-act="hide" title="Hide panel">✕</button></div></div>
    <div class="panel-diagram">${diagramSvg(dg)}</div>
    <p class="panel-tip">Hover a table to see its joins. Click a table or column name to insert it into the editor you last used.</p>
    <div class="panel-tables">
    ${dg.tables.map((t) => `
      <details class="panel-tbl" ${['orders', 'customers', 'shops'].includes(t.name) ? 'open' : ''}>
        <summary><code class="ins" data-ins="${esc(t.view ? t.name : t.name)}">${esc(t.name)}</code>${t.view ? ' <span class="badge">view</span>' : ''}<span class="n" data-rowcount-short="${esc(t.name)}">${app.rowCounts?.[t.name] != null ? Number(app.rowCounts[t.name]).toLocaleString() : ''}</span></summary>
        <div class="panel-grain">${esc(t.grain || '')}</div>
        ${t.columns.map((c) => `<div class="panel-col" title="${esc([c.type, c.ref ? '→ ' + c.ref : '', c.note || ''].filter(Boolean).join('  ·  '))}">
          <span class="ins ${c.name.startsWith('(') ? 'noins' : ''}" data-ins="${esc(c.name)}">${esc(c.name)}</span>${c.key ? `<b class="k ${c.key}">${c.key.toUpperCase()}</b>` : ''}
          <span class="ty">${c.ref ? '→ ' + esc(c.ref) : esc(c.type)}</span></div>
          ${c.note ? `<div class="panel-note">${esc(c.note)}</div>` : ''}`).join('')}
      </details>`).join('')}
    </div>`;
  panel.querySelector('[data-act=diagram]').onclick = openDiagram;
  wireDiagram(panel.querySelector('.panel-diagram svg'), (t) => insertIntoEditor(t));
  panel.querySelector('[data-act=hide]').onclick = () => { store.panel = false; save(); applyPanel(); };
  panel.querySelectorAll('.ins:not(.noins)').forEach((el) => el.addEventListener('click', (e) => { e.preventDefault(); insertIntoEditor(el.dataset.ins); }));
}
