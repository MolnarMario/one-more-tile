#!/usr/bin/env node
/* ============================================================================
 * _headless.js — run the in-browser dev hooks unattended, in headless Chrome.
 *
 *   node _headless.js bake       <maps|all> [--jobs N] [--sink dir]
 *   node _headless.js audit      <maps|all> [--jobs N]
 *   node _headless.js verifybake <maps|all> [--jobs N]
 *   node _headless.js smoke      [maps|all]
 *       options: --chrome <exe> (or CHROME_PATH)  --timeout <minutes, default 90>
 *
 * Replaces "open one tab per map and keep reading its title": each map runs in
 * its OWN headless Chrome (separate process, so they really run in parallel —
 * same-site tabs in one browser can share a renderer main thread), and the
 * page's verdict and progress are read over the DevTools protocol. No npm
 * dependencies: Node's own fetch + WebSocket talk to Chrome directly.
 *
 * The pages are served by _dev_server.js (started in-process on a free
 * loopback port), so ?bake= payloads land in --sink (default .scratch/bake/,
 * which is gitignored). A bake only counts as done when the title is exactly
 * "BAKE DONE" — the page answers that only after every POST was written — AND
 * the payload on disk parses and carries a passing bake-time audit.
 *
 * smoke = the routine check for "did this change break anything else", about a
 * minute for every map: a normal boot, like a player's (bake ON), the Single
 * Player grid must build exactly one card per map with no exception, then each
 * map is opened from the menu and taken through all five tiers. Every one of
 * them must really come from the shipped clues (not from a cache or a silent
 * regeneration), have the right number of them, no locked cells, and be solvable
 * from those clues alone. It does not prove the shipped bytes are what the
 * generator makes: that is verifybake, needed when generation changed.
 *
 * Locked maps (CLAUDE.md §7e) need their access code in the LOCK_PIN env var:
 * the hook modes refuse one without it, and smoke reports it as SKIPPED, which
 * is counted apart from the maps that passed.
 *
 * Exit code 0 only if nothing failed.
 * ==========================================================================*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('./_map_lib.js');
const devServer = require('./_dev_server.js');
const { launch, findChrome, wait } = require('./_browser.js');

const ROOT = __dirname;

// Open `url` in one headless browser with a throwaway profile and poll
// `check(evaluate)` every second until it returns a non-null result.
// Resolves { result, exceptions, consoleErrors, ms }.
async function runPage(o){
  const t0 = Date.now(), b = await launch(o);
  try {
    const p = await b.page({ onConsole: o.onConsole });
    await p.goto(o.url);
    for (;;){
      await wait(o.pollMs || 1000);
      if (!b.alive()) throw new Error('Chrome exited mid-run');
      let result = null;
      try { result = await o.check(p.ev); } catch (e) { if (!/Execution context|Cannot find context|navigat/i.test(e.message)) throw e; }
      if (result !== null && result !== undefined) return { result, exceptions: p.exceptions, consoleErrors: p.consoleErrors, ms: Date.now() - t0 };
      if (!b.left()) throw new Error('timed out after ' + Math.round(o.timeoutMs / 60000) + ' min');
    }
  } finally {
    await b.close();
  }
}

// ---- the dev-hook modes -------------------------------------------------------
const VERDICT = {   // title prefix → pass?
  audit:      t => /^AUDIT (PASS|FAIL|ERROR)/.test(t) ? t === 'AUDIT PASS' : null,
  bake:       t => /^BAKE (DONE|ERROR)/.test(t) ? t === 'BAKE DONE' : null,
  verifybake: t => /^BAKE VERIFY (PASS|FAIL|ERROR)/.test(t) ? t === 'BAKE VERIFY PASS' : null,
};

// A locked map (CLAUDE.md §7e) can only be built with its access code, which is
// read from LOCK_PIN and handed to the page as &pin= on the loopback dev server.
// Never stored; without it, locked maps are refused (hooks) or skipped (smoke).
const PIN = process.env.LOCK_PIN || '';
const pinQ = () => PIN ? '&pin=' + encodeURIComponent(PIN) : '';
async function runHook(mode, id, ctx){
  if (lockedIds().includes(id) && !PIN) throw new Error(id + ' is a locked map: set LOCK_PIN to its access code');
  const url = ctx.server.url + '/index.html?' + mode + '=' + encodeURIComponent(id) + pinQ();
  const tag = ('[' + id + ']').padEnd(18);
  const f = path.join(ctx.server.sink, id + '.bake.json');
  if (mode === 'bake') try { fs.unlinkSync(f); } catch (e) {}   // only THIS run's payload may count
  const r = await runPage({ chrome: ctx.chrome, url, timeoutMs: ctx.timeoutMs, log: ctx.log,
    onConsole: (type, text) => { if (/^\[(audit|bake|verifybake)\]/.test(text) && !/verdict/.test(text)) ctx.log(tag + text.replace(/^\[\w+\] /, '')); },
    check: async ev => {
      const t = await ev('document.title');
      const pass = VERDICT[mode](t || '');
      if (pass === null) return null;
      return { title: t, pass, body: await ev("(document.getElementById('auditOut')||{}).textContent||''") };
    } });
  let pass = r.result.pass && !r.exceptions.length;
  const notes = [];
  if (r.exceptions.length) notes.push('exceptions: ' + r.exceptions.join(' | '));
  if (mode === 'bake' && pass){
    // the title promises the POST landed; prove the file is there and sound
    try {
      const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (rec.id !== id || !rec.sol || !rec.clue) throw new Error('payload incomplete');
      const ap = lib.auditProblems(rec.audit, ctx.tiers);
      if (ap.length) throw new Error(ap.join('; '));
      notes.push('payload ' + path.relative(ROOT, f));
    } catch (e) { pass = false; notes.push(e.message); }
  }
  if (!r.result.pass) notes.push(r.result.title + (r.result.body ? '\n' + r.result.body.split('\n').slice(2).join('\n') : ''));
  return { id, pass, ms: r.ms, notes };
}

// The routine check. In the page, as a player's browser would do it: open a map from
// the menu, then every other tier, and re-solve each board from its clues alone.
const SMOKE_ONE = `async id => {
  const t0 = performance.now(), out = [];
  if (mapLockedOut(id)) { await harnessUnlock(); if (mapLockedOut(id)) return { note: 'LOCK_PIN did not open it' }; }
  menuOpenGrid('solo');
  await menuPlay(id, true);
  if (!editsOpen() || currentMap !== id) return { note: 'did not open' };
  const opened = Math.round(performance.now() - t0);
  for (const d of [difficulty, ...DIFF_ORDER.filter(x => x !== difficulty)]) {
    if (d !== difficulty && !(await openBoard({ map: id, diff: d, quick: true }))) { out.push(d + ': did not open'); continue; }
    let lk = 0, nc = clueCount(clue), px = 0;
    for (let i = 0; i < N; i++) if (locked[i]) lk++;
    for (const pz of PICROSS) px += auditSolvePicross(pz);
    const rec = BAKED.clue[id], want = rec && rec.n ? rec.n[d] : -1, left = auditSolveRegions(DIFF[d].basicOnly);
    if (clueSource !== 'bake') out.push(d + ': clues came from ' + clueSource + ', not the bake');
    if (nc !== want) out.push(d + ': ' + nc + ' clues, expected ' + want);
    if (lk || left || px) out.push(d + ': locked ' + lk + ', unsolvable tiles ' + left + ', picross ' + px);
  }
  return { opened, bad: out };
}`;
async function runSmoke(ids, ctx){
  const tag = '[smoke]'.padEnd(18), rows = [], locked = lockedIds();
  const add = (id, state, note, ms) => { rows.push({ id, pass: state !== 'FAIL', skipped: state === 'skipped', ms: ms || 0, notes: [note] }); ctx.log(tag + id + ': ' + state + ' — ' + note); };
  const url = ctx.server.url + '/index.html' + (PIN ? '?' + pinQ().slice(1) : '');
  const b = await launch({ chrome: ctx.chrome, timeoutMs: ctx.timeoutMs, log: ctx.log });
  const open = async () => {
    const p = await b.page({ context: await b.context() });
    await p.goto(url);
    await p.until("typeof menuOpenGrid === 'function' && document.getElementById('menuScreen').classList.contains('show')", 30000, 'the menu');
    return p;
  };
  try {
    const p = await open();
    // exactly one card per map, no more, no fewer (a duplicate must not mask a missing one)
    const g = await p.ev("(() => { menuOpenGrid('solo'); return { cards: [...document.querySelectorAll('.mapCard')].map(c => c.dataset.id), ids: MAPS.map(m => m.id) }; })()");
    const same = g.cards.length === g.ids.length && g.cards.slice().sort().join() === g.ids.slice().sort().join() && !p.exceptions.length;
    add('menu grid', same ? 'ok' : 'FAIL', g.cards.length + ' cards for ' + g.ids.length + ' maps' + (same ? ', one per map' : ' — cards [' + g.cards.slice().sort() + '] ' + p.exceptions.join(' | ')));
    await p.close();
    const list = (ids || g.ids).slice();
    await Promise.all(Array.from({ length: ctx.jobs }, async () => {
      while (list.length){
        const id = list.shift(), t0 = Date.now();
        if (locked.includes(id) && !PIN){ add(id, 'skipped', 'private map: set LOCK_PIN to include it'); continue; }
        try {
          const q = await open(), r = await q.ev('(' + SMOKE_ONE + ')(' + JSON.stringify(id) + ')');
          const bad = (r.bad || [r.note]).concat(q.exceptions);
          add(id, bad.length ? 'FAIL' : 'ok', bad.length ? bad.join(' · ') : 'shipped clues on all ' + ctx.tiers.length + ' tiers, each solvable, open in ' + (r.opened / 1000).toFixed(1) + 's', Date.now() - t0);
          await q.close();
        } catch (e) { add(id, 'FAIL', e.message, Date.now() - t0); }
      }
    }));
  } finally { await b.close(); }
  return rows;
}

async function main(mode, ids, opts){
  const o = opts || {};
  const log = o.log || (m => console.log(m));
  // ids become sink file names — validate here, not only in the CLI, so a
  // module caller (_release_map.js) can never steer a path out of the sink
  if (!['bake', 'audit', 'verifybake', 'smoke'].includes(mode)) throw new Error('unknown mode ' + mode);
  if (ids !== null){
    const all = mapIds();
    if (!Array.isArray(ids) || !ids.length) throw new Error('no maps given');
    const bad = ids.filter(id => typeof id !== 'string' || !lib.ID_RE.test(id) || !all.includes(id));
    if (bad.length) throw new Error('not valid MAPS ids: ' + bad.map(x => JSON.stringify(x)).join(', '));
  } else if (mode !== 'smoke') throw new Error(mode + ' needs a map list');
  const chrome = findChrome(o.chrome);
  const server = await devServer.start({ sink: o.sink, log: m => log('[server]'.padEnd(18) + m) });
  const tiers = lib.constStrArray(lib.toLF(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')), 'DIFF_ORDER');
  const ctx = { chrome, server, log, tiers, timeoutMs: (o.timeoutMin || 90) * 60000,
    jobs: Math.max(1, Math.min(4, o.jobs || Math.floor(os.cpus().length / 3))) };   // smoke: maps open at once, in one Chrome
  log('chrome: ' + chrome);
  log('serving: ' + server.url + '   sink: ' + path.relative(ROOT, server.sink));
  const t0 = Date.now();
  let results;
  try {
    if (mode === 'smoke') results = await runSmoke(ids, ctx);
    else {
      const jobs = Math.max(1, Math.min(ids.length, o.jobs || Math.max(1, Math.floor(os.cpus().length / 2))));
      log(mode + ' ' + ids.join(', ') + '  (' + jobs + ' at a time, one Chrome each)');
      results = [];
      let next = 0;
      await Promise.all(Array.from({ length: jobs }, async () => {
        while (next < ids.length){
          const id = ids[next++];
          if (o.all && !PIN && lockedIds().includes(id)) { results.push({ id, pass: true, skipped: true, ms: 0, notes: [] }); log(('[' + id + ']').padEnd(18) + 'skipped — private map: set LOCK_PIN to include it'); continue; }
          try { results.push(await runHook(mode, id, ctx)); }
          catch (e) { results.push({ id, pass: false, ms: 0, notes: [e.message] }); }
          const r = results[results.length - 1];
          log(('[' + id + ']').padEnd(18) + (r.pass ? 'PASS' : 'FAIL') + (r.ms ? ' in ' + (r.ms / 60000).toFixed(1) + ' min' : '') + (r.pass ? '' : '  ' + r.notes.join(' · ')));
        }
      }));
    }
  } finally { await server.close(); }
  const ok = results.length > 0 && results.every(r => r.pass);
  const skipped = results.filter(r => r.skipped).length;
  log('');
  log(mode.toUpperCase() + ' ' + (ok ? 'PASS' : 'FAIL') + ' — ' + results.filter(r => r.pass && !r.skipped).length + ' passed, ' + results.filter(r => !r.pass).length + ' failed, ' + skipped + ' skipped, in ' + ((Date.now() - t0) / 60000).toFixed(1) + ' min');
  return { ok, skipped, results };
}

function mapIds(){
  const html = lib.toLF(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
  const ids = lib.mapsRows(html.split('\n')).rows.map(r => r.id);
  for (const id of ids) if (!lib.ID_RE.test(id)) throw new Error('MAPS id ' + JSON.stringify(id) + ' is not a valid map id');
  return ids;
}

function lockedIds(){
  const html = lib.toLF(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
  return lib.mapsRows(html.split('\n')).rows.filter(r => r.locked).map(r => r.id);
}

module.exports = { main, findChrome, runPage, mapIds };

if (require.main === module){
  const args = process.argv.slice(2);
  const opt = k => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };
  const pos = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && ['jobs', 'sink', 'chrome', 'timeout'].includes(args[i - 1].slice(2))));
  const mode = pos[0];
  if (!['bake', 'audit', 'verifybake', 'smoke'].includes(mode)){
    console.error('usage: node _headless.js <bake|audit|verifybake|smoke> <maps|all> [--jobs N] [--sink dir] [--chrome exe] [--timeout min]');
    process.exit(2);
  }
  const all = mapIds();
  const every = !pos[1] || pos[1] === 'all' || pos[1] === '1';
  let ids = every ? (mode === 'smoke' ? null : all) : pos[1].split(',').map(s => s.trim()).filter(Boolean);
  const unknown = (ids || []).filter(id => !all.includes(id));
  if (unknown.length){ console.error('! not in MAPS: ' + unknown.join(', ')); process.exit(2); }
  main(mode, ids, { all: every, jobs: +opt('jobs') || 0, sink: opt('sink'), chrome: opt('chrome'), timeoutMin: +opt('timeout') || 0 })
    .then(r => process.exit(r.ok ? 0 : 1), e => { console.error('! ' + (e && e.stack || e)); process.exit(1); });
}
