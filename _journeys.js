#!/usr/bin/env node
/* ============================================================================
 * _journeys.js — play through the ways a player could lose progress, and the
 * multiplayer, input and rendering rules, in throwaway browsers.
 *
 *   node _journeys.js                 everything
 *   node _journeys.js save guest      only journeys whose name contains a word
 *       options: --jobs N   --chrome <exe>   --from <git rev>
 *
 * --from also runs the upgrade journeys: saves made by playing that release are
 * opened in this build. Without it they are reported as skipped.
 *
 * Every journey gets its own browser contexts (separate localStorage and
 * IndexedDB) inside one temporary profile, a local server, and synthetic saves.
 * Online play runs the real PeerNet code over a stand-in for the peerjs library,
 * whose messages pass through this process, so they can be held back or dropped
 * at an exact point. Nothing leaves this computer.
 * ==========================================================================*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const devServer = require('./_dev_server.js');
const { launch, findChrome, wait } = require('./_browser.js');

// ---- what every page gets before the game's own scripts ----
const IN_PAGE = `
window.T = {
  dump(){ return { map: currentMap, seed: SEED, diff: difficulty, owner: BOARD && BOARD.owner, up: editsOpen(),
    state: Array.from(state.subarray(0, N)).join(''), zones: JSON.stringify(ZONES.map(z => Array.from(z.entries))),
    owners: Array.from({ length: N }, (_, i) => cellOwner[i] || '-').join(), pic: Array.from(picTier.subarray(0, PICROSS.length)).join(''),
    done: regionDone.map(Number).join(''), time: timerTotal(), wrong: [...wrong].sort((a, b) => a - b).join() }; },
  // everything stored for this player, minus locks, journals and caches
  store(){ const o = {}; for (const k of lsKeys('proverbs2-')) if (!/^proverbs2-(lock-|pending-|sync-)/.test(k)) o[k] = lsGet(k); return o; },
  slot(map, seed){ return readSlot(saveKeyFor(map, seed === undefined ? mapDef(map).seed : seed)); },
  free(n, skip){ const a = []; for (let i = 0, s = skip || 0; i < N && a.length < n; i++) if (zoneOf[i] < 0 && picrossOf[i] < 0 && !state[i] && cellOpen(i) && s-- <= 0) a.push(i); return a; },
  right(i){ return sol[i] ? 1 : 2; },
  put(i, s, pl){ coopActor = pl || players[0]; pushUndo(); setCell(i, s); },
  stitch(n, skip){ const a = T.free(n, skip); coopActor = players[0]; pushUndo(); for (const i of a) setCell(i, T.right(i)); return a; },
  // finish a whole region with the plots on it (or one plot) for the acting player; returns its id
  finish(r){ for (const q of (r < REG_PIX && regionPlots[r]) || []) if (!regionDone[q]) T.finish(q);
    coopActor = players[0]; pushUndo(); const z = zoneForRegion(r);
    if (z) { for (let p = 0; p < z.n * z.n; p++) if (!z.puzzle[p]) setZoneDigit(z, p, z.solution[p], players[0]); }
    else for (const i of regionCells[r]) if (!regionDone[r]) setCell(i, T.right(i));
    return r; },
  small(k){ return Array.from({ length: REG_PIX }, (_, r) => r).filter(r => !regionDone[r] && !regionPlots[r].includes(PICROSS[0].region)).sort((a, b) => regionPlots[a].length - regionPlots[b].length || regionCells[a].length - regionCells[b].length)[k || 0]; },
  digit(){ const z = ZONES[0]; let p = 0; while (z.puzzle[p] || z.entries[p]) p++; setZoneDigit(z, p, z.solution[p], players[0]); return p; },
  key(k, o){ (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, o))); },
  hide(){ Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); },
  show(){ Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); },
  toasts: [],
  sleep(ms){ return new Promise(r => setTimeout(r, ms)); },
};
document.addEventListener('DOMContentLoaded', () => {
  const t = document.getElementById('toast');
  if (t) new MutationObserver(() => T.toasts.push(t.textContent)).observe(t, { childList: true, characterData: true, subtree: true });
});
(() => {      // stand-in for peerjs, same shape, over the __bus binding
  let me = null;
  const bus = m => window.__bus(JSON.stringify(m));
  const em = o => { const h = {}; o.on = (e, f) => { (h[e] || (h[e] = [])).push(f); }; o.emit = (e, a) => (h[e] || []).forEach(f => f(a)); return o; };
  const conn = (mine, other) => em({ peer: other, open: false,
    send(d){ if (this.open) bus({ t: 'data', from: mine, to: other, d }); },
    close(){ if (!this.gone) { this.gone = true; this.open = false; bus({ t: 'close', from: mine, to: other }); delete me.conns[other]; } } });
  window.Peer = class { constructor(id){ em(this); this.id = typeof id === 'string' ? id : 'g' + Math.random().toString(36).slice(2, 9); this.conns = {}; me = this;
      bus({ t: 'here', from: this.id }); setTimeout(() => this.emit('open', this.id), 5); }
    connect(to){ const c = this.conns[to] = conn(this.id, to); bus({ t: 'connect', from: this.id, to }); return c; }
    destroy(){ for (const k in this.conns) this.conns[k].close(); } };
  window.__busIn = m => { if (!me || me.id !== m.to) return;
    if (m.t === 'nobody') { me.emit('error', Object.assign(new Error('Could not connect to peer ' + m.from), { type: 'peer-unavailable' })); return; }
    if (m.t === 'connect') { const c = me.conns[m.from] = conn(me.id, m.from); me.emit('connection', c); c.open = true; bus({ t: 'accept', from: me.id, to: m.from }); c.emit('open'); return; }
    const c = me.conns[m.from]; if (!c) return;
    if (m.t === 'accept') { c.open = true; c.emit('open'); }
    if (m.t === 'data') c.emit('data', m.d);
    if (m.t === 'close') { c.gone = true; c.open = false; delete me.conns[m.from]; c.emit('close'); } };
})();`;

const J = [];
const journey = (name, fn, o) => J.push(Object.assign({ name, fn }, o));
class Fail extends Error {}
const eq = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Fail(what + ': got ' + brief(got) + ', wanted ' + brief(want)); };
const ok = (v, what) => { if (!v) throw new Fail(what); };
const brief = v => { const s = JSON.stringify(v); return s && s.length > 160 ? s.slice(0, 150) + '… (' + s.length + ')' : s; };

// a player: a browser context of their own, with one or more tabs
class Player {
  constructor(env, name){ this.env = env; this.name = name; this.tabs = []; }
  async tab(o){
    o = o || {};
    if (!this.ctx) this.ctx = await this.env.b.context();
    const p = await this.env.b.page({ context: this.ctx });
    p.player = this; this.tabs.push(p); this.env.pages.push(p);
    await p.send('Runtime.addBinding', { name: '__bus' });
    p.onBinding = m => this.env.bus.from(p, JSON.parse(m));
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: IN_PAGE });
    if (o.seed) { await p.goto(this.env.url + '/CNAME'); await p.until("location.pathname === '/CNAME'"); await p.ev('(s => { for (const k in s) localStorage.setItem(k, s[k]); })(' + JSON.stringify(o.seed) + ')'); }
    // Windows runs the worker threads of a windowless Chrome about ten times slower, so boards
    // are generated on the page here; the cache journey uses the workers and compares the two
    p.load = async (file, q) => { await p.goto(this.env.url + '/' + (file || 'index.html') + (q === undefined ? '?nowork=1' : q)); await p.until("typeof openBoard === 'function' && document.getElementById('menuScreen').classList.contains('show')", 20000, 'the menu'); };
    p.reload = async () => { await p.ev('window.__old = 1'); await p.send('Page.reload'); await p.until("!window.__old && typeof openBoard === 'function' && document.getElementById('menuScreen').classList.contains('show')", 20000, 'the reload'); };
    p.solo = async id => { await p.ev("MENU.mode = 'solo'; menuPlay(" + JSON.stringify(id) + ', true)'); await p.until('editsOpen() && currentMap === ' + JSON.stringify(id), 20000, id + ' to open'); };
    p.dump = () => p.ev('T.dump()');
    p.settle = () => p.ev('flushSave()');
    if (!o.bare) await p.load(o.file, o.q);
    return p;
  }
}
// routes the stand-in peerjs messages between pages
class Bus {
  constructor(){ this.at = new Map(); this.chain = new Map(); this.held = null; this.log = []; }
  from(page, m){
    if (m.t === 'here') { this.at.set(m.from, page); return; }
    if (m.t === 'data') this.log.push(m.d.type);
    if (this.held && this.held.match(m)) { this.held.q.push(m); return; }
    this.pass(m);
  }
  pass(m){
    const to = this.at.get(m.to);
    if (!to) { if (m.t === 'connect') this.pass({ t: 'nobody', from: m.to, to: m.from }); return; }
    const run = (this.chain.get(m.to) || Promise.resolve()).then(() => to.ev('window.__busIn && __busIn(' + JSON.stringify(m) + '), 0')).catch(() => {});
    this.chain.set(m.to, run);
  }
  hold(match){ this.held = { match, q: [] }; }
  release(){ const h = this.held; this.held = null; for (const m of h.q) this.pass(m); }
  idOf(page){ for (const [id, p] of this.at) if (p === page) return id; }
  // the page vanished without a goodbye: its connections close, as WebRTC would report
  vanish(page){ const id = this.idOf(page); this.at.delete(id); for (const to of this.at.keys()) this.pass({ t: 'close', from: id, to }); }
}
async function host(p, guests){
  await p.ev('maxGuests = ' + (guests || 1) + "; startNet(PeerNet(), 'host', 'room', () => {}, () => {}), 0");
  await p.until("online && onlineRole === 'host'");
}
async function join(p){
  await p.ev("startNet(PeerNet(), 'join', 'room', () => {}, () => {}), 0");
  await p.until('guestLive() && editsOpen()', 20000, p.player.name + ' to get the board');
}
const same = async (a, b, what, keys) => { const [x, y] = [await a.dump(), await b.dump()]; for (const k of keys || ['map', 'seed', 'diff', 'state', 'zones', 'pic', 'done']) eq(y[k], x[k], what + ' (' + k + ')'); };
// a stored record, without its clock
const marks = s => ({ state: s.state, zones: s.zones, pic: s.pic, done: s.done });

module.exports = { journey, eq, ok, wait, host, join, same, marks, Player };
require('./_journeys_play.js');

async function main(){
  const args = process.argv.slice(2), opt = k => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };
  const words = args.filter((a, i) => !a.startsWith('--') && !(i && args[i - 1].startsWith('--')));
  const list = J.filter(j => !words.length || words.some(w => j.name.includes(w)));
  if (!list.length) { console.error('no journey matches ' + words.join(' ')); process.exit(2); }
  const from = opt('from');
  let old = null;
  if (from) {
    old = 'test-' + process.pid + '-from.html';   // test-*.html is gitignored
    fs.writeFileSync(path.join(__dirname, old), execFileSync('git', ['show', from + ':index.html'], { cwd: __dirname, maxBuffer: 1 << 26 }));
  }
  const t0 = Date.now(), res = [];
  const server = await devServer.start({});
  const b = await launch({ chrome: findChrome(opt('chrome')), timeoutMs: 15 * 60000, size: '900,640' });
  const jobs = +opt('jobs') || Math.max(1, Math.min(5, Math.floor(os.cpus().length / 3)));
  try {
    // journeys that measure speed wait for the others, then run one at a time
    for (const [q, at] of [[list.filter(j => !j.alone), jobs], [list.filter(j => j.alone), 1]]) await Promise.all(Array.from({ length: at }, async () => {
      while (q.length) {
        const j = q.shift(), t = Date.now();
        if (j.upgrade && !old) { res.push({ name: j.name, state: 'skipped' }); console.log('skip  ' + j.name + '  (needs --from <rev>)'); continue; }
        const env = { b, url: server.url, bus: new Bus(), pages: [], old, player: n => new Player(env, n) };
        let err = null;
        try { await Promise.race([j.fn(env), wait(j.ms || 90000).then(() => { throw new Fail('took longer than ' + (j.ms || 90000) / 1000 + ' s'); })]); } catch (e) { err = e; }
        const threw = env.pages.flatMap(p => p.exceptions).filter(x => !(j.expect && j.expect.test(x)));
        if (!err && threw.length) err = new Fail('the page threw: ' + threw.join(' | '));
        for (const p of env.pages) await p.close().catch(() => {});
        res.push({ name: j.name, state: err ? 'FAIL' : 'ok' });
        console.log((err ? 'FAIL  ' : 'ok    ') + j.name + '  ' + ((Date.now() - t) / 1000).toFixed(1) + 's' + (env.note ? '  ' + env.note : '') +
          (err ? '\n        ' + (err instanceof Fail ? err.message : err.stack.split('\n').slice(0, 6).join('\n        ')) + (threw.length ? '\n        threw: ' + threw.join(' | ') : '') : ''));
      }
    }));
  } finally {
    await b.close(); await server.close();
    if (old) fs.unlinkSync(path.join(__dirname, old));
  }
  const n = s => res.filter(r => r.state === s).length;
  console.log('\nJOURNEYS ' + (n('FAIL') ? 'FAIL' : 'PASS') + ' — ' + n('ok') + ' passed, ' + n('FAIL') + ' failed, ' + n('skipped') + ' skipped, in ' + Math.round((Date.now() - t0) / 1000) + ' s');
  process.exit(n('FAIL') ? 1 : 0);
}
if (require.main === module) main().catch(e => { console.error('! ' + (e && e.stack || e)); process.exit(1); });
