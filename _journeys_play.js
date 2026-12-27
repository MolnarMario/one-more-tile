// The journeys themselves (see _journeys.js, which runs them).
'use strict';
const { journey, eq, ok, wait, host, join, same, marks } = require(require.main.filename);

// someone with progress worth losing: castle on its original weave (tiles, a sudoku
// digit, a finished region, a picross patch begun) and zenitsu on a weave of their own
async function settled(env, name){
  const p = await env.player(name).tab();
  await p.solo('castle');
  await p.ev('T.stitch(40); T.digit(); T.finish(T.small()); T.put(PICROSS[0].cells[0], 1); timerBase += 61000; 0');
  await p.until("T.dump().done.includes('1')");
  ok((await p.settle()).ok, 'castle saves');
  await p.solo('zenitsu');
  ok(await p.ev('reweaveCanvas(12345)'), 'zenitsu is rewoven');
  await p.ev('T.stitch(25); timerBase += 30000; 0');
  ok((await p.settle()).ok, 'the new weave saves');
  return p;
}
const progress = p => p.ev("(() => { const o = {}; for (const k of Object.keys(T.store()).sort()) if (/-v3(-plots|-pic|-done)?$|-seeds$|-quotes$/.test(k)) o[k] = lsGet(k); return o; })()");

// ---------- 1: a friend's board never lands on your save ----------
for (const [how, leave] of [
  ['disconnect', async g => { await g.ev('leaveOnline()'); }],
  ['the host vanishes', async (g, h, env) => { await h.close(); env.bus.vanish(h); }],
  ['menu, same map', async g => { await g.solo('castle'); }],
  ['menu, other map', async g => { await g.solo('fighters'); }],
  ['host their own game', async g => { await g.ev("startNet(PeerNet(), 'host', 'room2', () => {}, () => {})"); }],
  ['close the tab', async g => { await g.reload(); await g.solo('zenitsu'); }],
]) journey('guest exit: ' + how, async env => {
  const h = await env.player('host').tab(), g = await settled(env, 'guest');
  await h.solo('castle'); ok(await h.ev('reweaveCanvas(777)'), 'the host reweaves'); await h.ev("setDifficulty('hard')"); await h.ev('T.stitch(30), 0');
  const before = await progress(g), was = await g.dump();
  await host(h); await join(g);
  await same(h, g, 'the guest has the host’s board');
  await g.ev('T.stitch(12), 0');
  await h.until("T.dump().owners.includes('g')", 5000, 'the guest’s stitches to arrive');
  // nothing on the borrowed board may reach storage, whatever the guest presses
  eq(await g.ev('resetGame()'), false, 'reset is refused');
  eq(await g.ev('reweaveCanvas(5)'), false, 'reweave is refused');
  eq(await g.ev("setDifficulty('easy')"), false, 'difficulty is refused');
  await g.ev('T.hide(), T.sleep(600)'); await g.ev('T.show(), 0');
  eq(await progress(g), before, 'the guest’s own records during the session');
  await leave(g, h, env);
  await g.until('editsOpen() && BOARD.owner === "solo"', 20000, 'the guest’s own board');
  if (!/menu|tab/.test(how)) { const now = await g.dump(); for (const k of ['map', 'seed', 'diff', 'state', 'zones', 'pic']) eq(now[k], was[k], 'back home (' + k + ')'); }
  if (/menu/.test(how)) eq((await g.dump()).diff, was.diff, 'the guest’s own difficulty');
  eq(await progress(g), before, 'the guest’s own records afterwards');
  await g.solo('zenitsu'); eq((await g.dump()).seed, 12345, 'their weave of zenitsu'); eq((await g.dump()).state, was.state, 'their marks on it');
  await g.ev('T.stitch(3)'); await g.settle(); ok((await g.ev("T.slot('zenitsu', 12345)")).state !== was.state, 'and it saves again');
});

journey('guest keeps the shared board', async env => {
  const h = await env.player('host').tab(), g = await settled(env, 'guest');
  await h.solo('castle'); await h.ev('T.stitch(90), 0');
  const own = marks(await g.ev("T.slot('castle')"));
  await host(h); await join(g);
  const shared = await g.dump();
  // the browser refuses to store it: say so, and change nothing
  await g.ev("Storage.prototype.setItem = (o => function (k, v) { if (/castle/.test(k)) throw new DOMException('full', 'QuotaExceededError'); return o.call(this, k, v); })(window.__set = Storage.prototype.setItem)");
  eq(await g.ev('keepSharedBoard()'), false, 'a refused write is reported');
  eq(marks(await g.ev("T.slot('castle')")), own, 'and leaves the old save alone');
  await g.ev('Storage.prototype.setItem = window.__set');
  eq(await g.ev('keepSharedBoard()'), true, 'kept');
  eq((await g.ev("T.slot('castle')")).state, shared.state, 'the kept board');
  await g.ev('leaveOnline()'); await g.until('editsOpen() && BOARD.owner === "solo"');
  eq((await g.dump()).state, shared.state, 'the kept board is the one to come back to');
  const kept = await g.ev("listKept('castle').map(k => ({ key: k.key, rec: unpackRec(k.rec) }))");
  eq(kept.length, 1, 'one earlier version'); eq(marks(kept[0].rec), own, 'which is what they had before');
  ok(await g.ev('restoreKept(' + JSON.stringify(kept[0].key) + ')'), 'it can be restored');
  eq((await g.dump()).state, own.state, 'and is back on screen');
  ok((await g.ev("listKept('castle').length")) === 2, 'the replaced board was kept too');
});

// ---------- 2: loads and saves ----------
journey('save: leaving at every point of a load', async env => {
  const p = await settled(env, 'player'), before = await progress(p);
  const at = {
    'while the picture decodes': "mapImage = (o => async id => { await T.cut(); return o(id); })(mapImage)",
    'during the cache lookup': "boardCacheProbe = (o => async () => { await T.cut(); return o(); })(boardCacheProbe)",
    'while it is woven': "regenClues = (o => (a, b) => { T.cut(); o(a, b); })(regenClues)",
    'during the animation': "beginGen = (o => (...a) => { o(...a); setTimeout(T.cut, 60); })(beginGen)",
  };
  for (const [when, patch] of Object.entries(at)) {
    await p.ev("T.cut = async () => { T.hide(); await T.sleep(20); T.show(); T.cuts = (T.cuts || 0) + 1; }; " + patch + '; 0');
    await p.ev("openBoard({ map: 'castle' }), 0"); await p.until('T.cuts', 10000, when);
    await p.reload();
    eq(await progress(p), before, 'reloaded ' + when);
    await p.solo('zenitsu');
  }
  eq((await p.dump()).state, before['proverbs2-zenitsu-s12345-v3'], 'and it opens as it was');
});
journey('save: a stitch right before the page goes', async env => {
  const p = await settled(env, 'player');
  await p.ev('T.stitch(5), 0'); const a = (await p.dump()).state;
  await p.reload(); await p.solo('zenitsu'); eq((await p.dump()).state, a, 'reload at once');
  // a crash of the write path: only the journal lands
  await p.ev('T.stitch(5); withLock = () => new Promise(() => {}); T.hide()'); const b = (await p.dump()).state;
  await p.reload(); await p.solo('zenitsu'); eq((await p.dump()).state, b, 'the closing page never got the lock');
  eq(await p.ev("lsKeys('proverbs2-pending-').length"), 0, 'the journal is folded in and gone');
  await p.ev('T.stitch(5), 0'); const c = (await p.dump()).state;
  await p.solo('castle'); eq((await p.ev("T.slot('zenitsu', 12345)")).state, c, 'a map switch stores it first');
  await p.ev('T.stitch(5), 0'); const d = (await p.dump()).state;
  ok(await p.ev('reweaveCanvas(99)'), 'reweave'); eq((await p.ev("T.slot('castle')")).state, d, 'a reweave stores it first');
  ok(!/[12]/.test((await p.dump()).state), 'the new weave starts empty');
  ok(await p.ev('reweaveCanvas(null)'), 'and back'); eq((await p.dump()).state, d, 'the original weave is as it was');
});
journey('save: a refused write', async env => {
  const p = await settled(env, 'player'), before = await progress(p);
  await p.ev("window.__set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (/-v3|pending/.test(k)) throw new DOMException('full', 'QuotaExceededError'); return __set.call(this, k, v); }");
  await p.ev('T.stitch(6), 0'); const live = (await p.dump()).state;
  await p.until("document.getElementById('saveNote').classList.contains('show')", 5000, 'the warning');
  await p.ev("MENU.mode = 'solo'; menuPlay('castle')");
  eq((await p.dump()).map, 'zenitsu', 'the switch is off'); eq((await p.dump()).state, live, 'the stitches are still up'); ok((await p.dump()).up, 'and it can be played');
  ok(await p.ev("document.getElementById('saveModal').classList.contains('show')"), 'the player is asked');
  eq(await progress(p), before, 'the last save is whole');
  await p.ev('Storage.prototype.setItem = __set; document.getElementById("btnSaveRetry").click()');
  await p.until("currentMap === 'castle' && editsOpen()", 15000, 'the switch to go on once it is saved');
  eq((await p.ev("T.slot('zenitsu', 12345)")).state, live, 'saved after the retry');
});
journey('save: edits the player let go stay gone', async env => {
  const p = await settled(env, 'player'), was = marks(await p.ev("T.slot('zenitsu', 12345)"));
  await p.ev("T.stitch(6, 50); T.real = putSlot; putSlot = () => ({ ok: false, why: 'write' }), 0"); const lost = (await p.dump()).state;
  await p.ev("openBoard({ map: 'castle' }), 0"); await p.until("document.getElementById('saveModal').classList.contains('show')", 8000, 'the question');
  await p.ev("putSlot = T.real; document.getElementById('btnSaveLeave').click(), 0"); await p.until("editsOpen() && currentMap === 'castle'", 20000);
  eq(await p.ev('lsKeys(JOURNAL_PREFIX)'), [], 'nothing waits to be folded in');
  await p.reload(); await wait(1500); eq(marks(await p.ev("T.slot('zenitsu', 12345)")), was, 'the save is the one from before');
  ok(await p.ev("listKept('zenitsu').some(k => unpackRec(k.rec).state === " + JSON.stringify(lost) + ')'), 'and what was let go can still be found');
});
journey('save: closing one tab never holds up another', async env => {
  const a = await settled(env, 'player'); let slowest = 0;
  for (let n = 0; n < 6; n++) {
    const b = await a.player.tab(); await b.solo('zenitsu'); const before = await a.ev("saveMs(lsGet(BOARD.key + '-time'))");
    // the other tab closes with a stitch and a minute that only its journal has
    await b.ev(`T.stitch(1, ${200 + n * 3}); timerStart -= 60000; 0`); const state = (await b.dump()).state; if (n % 2) ok((await b.settle()).ok, 'saved before it goes');   // then only play time is left for the journal
    await b.close();
    const free = await a.ev("(async () => { const t = performance.now(); const r = await withLock(BOARD.key, () => true); return [r, performance.now() - t]; })()"); eq(free[0], true, 'the lock is free'); slowest = Math.max(slowest, free[1]); ok(free[1] < 2000, 'and at once: ' + free[1]);
    await a.until('T.dump().state === ' + JSON.stringify(state), 9000, 'the tab that stayed to show it');
    const t = await a.ev("saveMs(lsGet(BOARD.key + '-time'))"); ok(t >= before + 60000 && t < before + 75000, 'its time, once: ' + before + ' -> ' + t); await a.until('!lsKeys(JOURNAL_PREFIX).length', 9000, 'no journal left');
    await a.ev(`T.stitch(1, ${60 + n * 3}), 0`); const r = await a.settle(); ok(r.ok, 'the tab that stayed saves: ' + r.why);
  }
  env.note = 'lock free after ' + Math.round(slowest) + ' ms at most';
});
const HOLD = "T.block = key => new Promise(ready => navigator.locks.request('proverbs2:' + key, () => { ready(); return new Promise(r => { T.letGo = r; }); }));";
journey('save: edits that cannot be put back are not hidden', async env => {
  const p = await settled(env, 'player'); await p.ev('T.stitch(4, 60); withLock = () => new Promise(() => {}); 0'); const state = (await p.dump()).state; await p.reload(); await p.until('!lsKeys(JOURNAL_PREFIX).length', 8000).catch(() => {});
  // the same again, with no room for the record this time
  const full = "window.__set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (/^proverbs2-zenitsu-s12345-v3$/.test(k)) throw new DOMException('full', 'QuotaExceededError'); return __set.call(this, k, v); }; 0";
  await p.solo('zenitsu'); eq((await p.dump()).state, state, 'put back'); await p.ev("T.stitch(4, 90); writeJournal(BOARD); T.j = JSON.stringify(Object.assign(JSON.parse(lsGet(journalKey(BOARD))), { tab: 'gone', at: 1 })); clearTimeout(saveTimer); dropJournal(BOARD); BOARD.saved = BOARD.edits; localStorage.setItem(JOURNAL_PREFIX + 'gone|' + BOARD.key, T.j), 0"); const more = (await p.dump()).state;
  await p.ev('openBoard({ map: "castle" })'); await p.ev(full); await p.ev('localStorage.setItem(JOURNAL_PREFIX + "gone|proverbs2-zenitsu-s12345-v3", T.j), 0'); await p.ev("openBoard({ map: 'zenitsu', seed: 12345 })");
  ok(await p.ev("/could not be put back/.test(document.getElementById('coopNotes').textContent)"), 'the player is told'); eq(await p.ev('lsKeys(JOURNAL_PREFIX).length'), 1, 'and the edits are still there');
  await p.ev('Storage.prototype.setItem = __set, 0'); await p.ev('openBoard({ map: "castle" })'); await p.ev("openBoard({ map: 'zenitsu', seed: 12345 })"); eq((await p.dump()).state, more, 'with room again they come back');
});
journey('save: a download that hangs does not keep a canvas shut', async env => {
  const p = await env.player('p').tab(); await p.ev("BAKED._pend.castle = new Promise(() => {}); T.opening = openBoard({ map: 'castle' }), 0"); await p.until("editsOpen() && currentMap === 'castle'", 45000, 'the canvas'); ok(await p.ev('clueSource') !== 'bake', 'made here instead');
});
journey('save: a journal that grows while it is folded in', async env => {
  const a = await settled(env, 'player'), b = await a.player.tab(); await b.solo('zenitsu');
  const [one, two, state] = await b.ev("(() => { const shot = () => { writeJournal(BOARD); return JSON.stringify(Object.assign(JSON.parse(lsGet(journalKey(BOARD))), { tab: 'gone', at: 1 })); }; T.stitch(2, 50); const x = shot(); T.stitch(3, 80); const y = shot(), s = captureBoard().state; clearTimeout(saveTimer); dropJournal(BOARD); BOARD.saved = BOARD.edits; return [x, y, s]; })()");
  await b.close();
  await a.ev(HOLD + " T.jk = JOURNAL_PREFIX + 'gone|' + BOARD.key; (async () => { await T.block(BOARD.key); localStorage.setItem(T.jk, " + JSON.stringify(one) + "); T.folding = recoverPending(BOARD.key); await T.sleep(300); localStorage.setItem(T.jk, " + JSON.stringify(two) + "); T.letGo(); await T.folding; })()");
  eq((await a.ev("T.slot('zenitsu', 12345)")).state, state, 'the last edits are the ones kept');
});
journey('save: nothing is stitched under a restore', async env => {
  const p = await settled(env, 'player'), old = (await p.dump()).state; await p.ev('resetGame()'); await p.ev('T.stitch(3, 40), 0'); ok((await p.settle()).ok, 'saved');
  const key = await p.ev("listKept('zenitsu').find(k => unpackRec(k.rec).state === " + JSON.stringify(old) + ").key"), now = (await p.dump()).state;
  await p.ev(HOLD + ' T.block(BOARD.key).then(() => { T.done = restoreKept(' + JSON.stringify(key) + '); return T.sleep(300); })'); await p.ev('T.stitch(4, 90), 0'); eq((await p.dump()).state, now, 'the board waits');
  await p.ev('T.letGo(), 0'); eq(await p.ev('T.done'), true, 'restored'); eq((await p.dump()).state, old, 'the version asked for'); await p.ev('T.stitch(1, 90), 0'); ok((await p.settle()).ok, 'and play goes on');
});
journey('save: another tab reshapes a patch while this one loads', async env => {
  const p = await settled(env, 'player'), rec = await p.ev("T.slot('zenitsu', 12345)"), c = await p.ev('PICROSS[0].cells[0]'), was = rec.pic; const pic = (was[0] === '0' ? '1' : '0') + was.slice(1), state = rec.state.slice(0, c) + '1' + rec.state.slice(c + 1);
  await p.solo('castle'); await p.ev("T.opening = openBoard({ map: 'zenitsu', seed: 12345 }), 0"); await p.until('!BOARD && GEN.active', 8000, 'the load');
  await p.ev("localStorage.setItem('proverbs2-zenitsu-s12345-v3', " + JSON.stringify(state) + "); localStorage.setItem('proverbs2-zenitsu-s12345-v3-pic', '" + pic + "'), 0"); eq(await p.ev('T.opening'), true, 'it opens');
  eq(await p.ev('[picTier[0], state[' + c + ']]'), [+pic[0], 1], 'the patch has the shape its marks were made on'); await p.ev('T.stitch(1, 90), 0'); ok((await p.settle()).ok, 'saved'); eq((await p.ev("T.slot('zenitsu', 12345)")).pic, pic, 'and keeps it');
});
journey('save: closing at once when nothing can be stored', async env => {
  const p = await settled(env, 'player'), ask = "(() => { const e = new Event('beforeunload', { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; })()";
  eq(await p.ev('T.stitch(1, 40), ' + ask), false, 'the journal has it: no question'); ok((await p.settle()).ok, 'saved');
  await p.ev('window.__set = Storage.prototype.setItem; 0'); eq(await p.ev("Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }, T.stitch(1, 60), " + ask), true, 'the player is asked first'); await p.ev('Storage.prototype.setItem = __set, 0'); ok((await p.settle()).ok, 'saved after all');
});
journey('save: a write that stops half way', async env => {
  const p = await settled(env, 'player'), before = await progress(p);
  await p.ev("window.__set = Storage.prototype.setItem; window.n = 0; Storage.prototype.setItem = function (k, v) { if (/-v3-pic$/.test(k) && n++ < 1) throw new DOMException('full', 'QuotaExceededError'); return __set.call(this, k, v); }; T.stitch(6), 0");
  const r = await p.settle(); eq([r.ok, r.restored], [false, true], 'reported, and rolled back'); eq(await progress(p), before, 'every part of the old record');
  ok((await p.settle()).ok, 'the next try works');
});
journey('save: a rollback in a storage that is nearly full', async env => {
  const p = await env.player('p').tab();
  // the new record shrinks one part, grows the next into that room, and then hits the limit
  eq(await p.ev(`(() => { const rec = (a, b, c) => ({ state: 'a'.repeat(a), zones: 'b'.repeat(b), pic: 'c'.repeat(c), time: '1', pct: '1', done: '1' }), old = rec(50, 10, 1);
    putSlot('tq', old); const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { let n = v.length; for (const [, s] of SLOT_FIELDS) if ('tq' + s !== k) n += (this.getItem('tq' + s) || '').length; if (n > 66) throw new DOMException('full', 'QuotaExceededError'); return set.call(this, k, v); };
    const r = putSlot('tq', rec(10, 45, 20)); Storage.prototype.setItem = set; return [r.ok, r.restored, JSON.stringify(readSlot('tq')) === JSON.stringify(old)]; })()`), [false, true, true], 'the old record is whole again');
});
journey('save: the other tab’s version, after that tab took its change back', async env => {
  const p = await settled(env, 'player'); await p.ev('syncFromStore = () => {}, 0'); const was = (await p.dump()).state;
  await p.ev("T.k = BOARD.key; T.old = lsGet(T.k); localStorage.setItem(T.k, T.old.replace('0', '1')); T.stitch(5, 40), 0"); eq((await p.settle()).why, 'conflict', 'a conflict'); ok((await p.dump()).state !== was, 'with stitches of its own');
  await p.ev('localStorage.setItem(T.k, T.old); resolveConflict(false)'); await p.until('editsOpen()', 20000);
  eq((await p.dump()).state, was, 'the chosen version is on screen');
  await p.ev('T.stitch(1, 80), 0'); ok((await p.settle()).ok, 'and play goes on'); eq((await p.ev("T.slot('zenitsu', 12345)")).state, (await p.dump()).state, 'from there');
});
journey('save: two tabs on one canvas', async env => {
  const a = await settled(env, 'player'), b = await a.player.tab();
  await b.solo('zenitsu');
  await a.ev('T.stitch(4), 0'); ok((await a.settle()).ok, 'tab A saves');
  await b.until('T.dump().state === ' + JSON.stringify((await a.dump()).state), 4000, 'tab B to pick it up');
  // both change it before either has seen the other
  await a.ev('syncFromStore = () => {}, 0'); await b.ev('syncFromStore = () => {}, 0');
  await a.ev('T.stitch(4), 0'); await b.ev('T.stitch(7, 30), 0');
  const A = (await a.dump()).state, B = (await b.dump()).state;
  const [ra, rb] = await Promise.all([a.settle(), b.settle()]);
  eq([ra, rb].filter(r => r.ok).length, 1, 'only one of the two is stored'); eq([ra, rb].find(r => !r.ok).why, 'conflict', 'the other is told');
  const [won, lost, L] = ra.ok ? [A, B, b] : [B, A, a];
  eq((await a.ev("T.slot('zenitsu', 12345)")).state, won, 'the stored one is whole'); eq((await L.dump()).state, lost, 'the other is still on screen');
  await L.ev('resolveConflict(true)');
  eq((await a.ev("T.slot('zenitsu', 12345)")).state, lost, 'the player chose this one');
  eq(await a.ev("listKept('zenitsu').map(k => unpackRec(k.rec).state)"), [won], 'and the other was kept');
});
journey('save: a tab writes between check and commit', async env => {
  const a = await settled(env, 'player'), b = await a.player.tab();
  await b.solo('zenitsu'); for (const t of [a, b]) await t.ev('syncFromStore = () => {}, 0');
  // tab A holds the lock mid-commit; tab B has to wait for it and then see the conflict
  await a.ev("T.stitch(3); T.gate = withLock(BOARD.key, () => { const t = performance.now(); while (performance.now() - t < 500); return commitBoard(BOARD); }), 0");
  await b.ev('T.stitch(9, 12), 0');
  const [ra, rb] = await Promise.all([a.ev('T.gate'), b.settle()]);
  eq([ra.ok, rb.ok, rb.why], [true, false, 'conflict'], 'A lands, B is stopped');
  eq((await b.ev("T.slot('zenitsu', 12345)")).state, (await a.dump()).state, 'A’s save is intact');
});
journey('save: digits that cannot be read are set aside', async env => {
  const p = await settled(env, 'player'); await p.solo('castle');
  await p.ev('T.stitch(5), 0'); ok((await p.settle()).ok, 'saved'); const good = await p.ev('readSlot(BOARD.key)');
  eq(await p.ev('slotUnread(readSlot(BOARD.key))'), false, 'an ordinary save reads whole');
  const asText = JSON.parse(good.zones); asText[0] = asText[0].join('');
  for (const bad of ['[[1,2', '{"a":1}', JSON.stringify([[1, 2, 3]]), JSON.stringify(asText)]) {
    await p.solo('zenitsu'); await p.ev("localStorage.setItem(saveKeyFor('castle', mapDef('castle').seed) + '-plots', " + JSON.stringify(bad) + '), 0'); await p.solo('castle');
    eq((await p.dump()).state, good.state, 'the tiles still load'); await p.ev('T.stitch(1, 40), 0'); ok((await p.settle()).ok, 'and play goes on');
    ok(await p.ev("listKept('castle').some(k => unpackRec(k.rec).zones === " + JSON.stringify(bad) + ')'), 'the original digits were kept: ' + bad);
    await p.solo('zenitsu'); await p.ev('for (const [f, s] of SLOT_FIELDS) localStorage.setItem(saveKeyFor("castle", mapDef("castle").seed) + s, ' + JSON.stringify(good) + '[f]); 0');
  }
});
journey('save: the other tab’s version, half way through something else', async env => {
  const a = await settled(env, 'player'), b = await a.player.tab(); await b.solo('zenitsu');
  for (const t of [a, b]) await t.ev('syncFromStore = () => {}, 0');
  await a.ev('T.stitch(4), 0'); ok((await a.settle()).ok, 'A saves'); const A = (await a.dump()).state;
  await b.ev('T.stitch(7, 30), 0'); const B = (await b.dump()).state;
  eq(await b.ev("setDifficulty(difficulty === 'hard' ? 'easy' : 'hard')"), false, 'the conflict stops the switch');
  await b.ev('window.__d = difficulty, 0'); await b.ev('resolveConflict(false)');
  await b.until('difficulty !== __d && editsOpen()', 20000, 'the switch to go on'); eq((await b.dump()).state, A, 'on the version that was chosen');
  ok((await b.settle()).ok, 'with nothing left to settle'); eq((await b.ev("T.slot('zenitsu', 12345)")).state, A, 'which is what is stored');
  ok(await b.ev("listKept('zenitsu').some(k => unpackRec(k.rec).state === " + JSON.stringify(B) + ')'), 'the other was kept');
});
// Each tab adds one, over and over, under the game’s own lock. A lost addition is a
// save that would have been written over another tab’s without anyone noticing.
const addUp = async (env, prep, n) => {
  const pl = env.player('player'), tabs = [await pl.tab(), await pl.tab(), await pl.tab()], t = Date.now();
  for (const p of tabs) await p.ev(prep);
  const refused = await Promise.all(tabs.map(p => p.ev(`(async () => { let bad = 0; for (let k = 0; k < ${n}; k++) { const r = await withLock('race', () => { localStorage.setItem('race', +(localStorage.getItem('race') || 0) + 1); return { ok: true }; }); if (!r.ok) bad++; } return bad; })()`)));
  await wait(300); eq([refused, await tabs[0].ev("+localStorage.getItem('race')")], [[0, 0, 0], 3 * n], 'every write counts'); env.note = Math.round((Date.now() - t) / 3 / n) + ' ms each';
  return tabs;
};
journey('save: a lock shows the last tab’s writes', async env => {
  const [a, b] = await addUp(env, '0', 150);
  eq(await b.ev("navigator.locks.query().then(q => q.held.filter(l => l.name.startsWith(markLock('race'))).length)"), 3, 'one mark a tab, no more');
  // the tab with the newest number goes; the numbers go on from there
  await a.ev("withLock('race', () => { localStorage.setItem('race', 'last'); return { ok: true }; })"); await a.close();
  eq(await b.ev("withLock('race', () => ({ ok: true, v: localStorage.getItem('race') }))"), { ok: true, v: 'last' }, 'after the last writer closed');
});
journey('save: nothing is stored on a storage known to be old', async env => {
  const a = await settled(env, 'player'), b = await a.player.tab(); await b.solo('zenitsu'); await b.ev('syncFromStore = () => {}, 0');
  const old = await b.ev('readSlot(BOARD.key)'); await a.ev('T.stitch(4), 0'); ok((await a.settle()).ok, 'A saves'); const A = (await a.dump()).state;
  // tab B goes on seeing what was there before A wrote, for longer than it is ready to wait
  await b.ev(`T.old = ${JSON.stringify(old)}; T.key = BOARD.key; T.real = Storage.prototype.getItem; T.late = true; Storage.prototype.getItem = function (k) { if (T.late && k === SYNC_PREFIX + T.key) return '0'; if (T.late) for (const [f, s] of SLOT_FIELDS) if (k === T.key + s) return T.old[f]; return T.real.call(this, k); }; T.stitch(7, 30), 0`);
  const r = await b.settle(); eq([r.ok, r.why], [false, 'busy'], 'B does not store'); eq((await a.ev("T.slot('zenitsu', 12345)")).state, A, 'A’s save stands');
  await b.ev('T.late = false, 0'); eq((await b.settle()).why, 'conflict', 'once it can see A’s save, it asks');
  // a wiped storage is another matter: the number will never come, and saving has to go on
  await b.ev("localStorage.clear(), 0"); const w = await b.ev("withLock(T.key, () => ({ ok: true }))"); ok(w.ok, 'after a wipe the lock works again');
});
journey('save: a new weave survives another tab choosing one at the same time', async env => {
  const p = await env.player('p').tab(), o = await p.player.tab();
  // the other tab's choice for another canvas arrives while ours waits for the lock
  await o.ev("withLock('seeds', () => { const t = performance.now(); while (performance.now() - t < 400); localStorage.setItem(SEED_KEY, JSON.stringify({ zenitsu: 5 })); return { ok: true }; }), 0");
  await p.ev("recordSeed('castle', 4242)"); eq(await p.ev("[seedFor('castle'), seedFor('zenitsu')]"), [4242, 5], 'in memory'); eq(await p.ev('readSeeds()'), { zenitsu: 5, castle: 4242 }, 'and stored');
});
journey('save: clearing or importing does not reach into a session opened meanwhile', async env => {
  const p = await settled(env, 'player'), hold = await p.player.tab(); const was = await p.dump(), code = await p.ev('exportCode()');
  for (const act of ['resetGame()', 'importCode(' + JSON.stringify(code) + ')']) {
    await hold.ev("(() => { T.free1 = null; navigator.locks.request('proverbs2:' + saveKeyFor('zenitsu', 12345), () => new Promise(r => { T.free1 = r; })); })(), 0"); await hold.until('!!T.free1');
    await p.ev('T.done = null; ' + act + '.then(r => { T.done = [r && r.ok !== undefined ? r.ok : r]; }), 0'); await wait(300); await host(p); await hold.ev('T.free1(), 0');
    await p.until('!!T.done', 15000, 'an answer'); eq(await p.ev('T.done'), [false], act.slice(0, 10) + ' is called off'); eq((await p.dump()).state, was.state, 'the shared board stands'); ok(await p.ev('hostLive()'), 'and so does the session');
    await p.ev('endSession()'); await p.until('editsOpen() && !net', 20000);
  }
});
journey('save: the same without Web Locks', async env => { await addUp(env, 'locksOK = false, 0', 8); }, { alone: true });
journey('save: a failed or overtaken load', async env => {
  const p = await settled(env, 'player'), was = await p.dump();
  await p.ev("window.__src = mapDef('castle').src; mapDef('castle').src = 'data:image/png;base64,AAAA'");
  await p.ev('mapImgCache = {}, 0');
  eq(await p.ev("openBoard({ map: 'castle' })"), false, 'a broken picture'); const now = await p.dump();
  for (const k of ['map', 'state', 'zones', 'seed', 'up']) eq(now[k], was[k], 'the old board stays (' + k + ')');
  await p.ev("mapDef('castle').src = __src, 0");
  // three switches at once: the last one wins and nothing of the others lands
  await p.ev("openBoard({ map: 'castle' }), openBoard({ map: 'angels' }), T.sleep(150).then(() => openBoard({ map: 'fighters' })), 0");
  await p.until("editsOpen() && currentMap === 'fighters'", 20000); await wait(1500);
  eq([(await p.dump()).map, (await p.dump()).owner], ['fighters', 'solo'], 'the last one is up');
  // something breaks after the old board is gone: the previous one comes back
  await p.ev("window.__b = buildLayout; buildLayout = () => { buildLayout = __b; throw new Error('boom'); }, 0");
  eq(await p.ev("openBoard({ map: 'castle' })"), false, 'reported'); await p.until("editsOpen() && currentMap === 'fighters'", 15000, 'the previous canvas');
});
journey('save: reset keeps a copy', async env => {
  const p = await settled(env, 'player'), was = marks(await p.ev("T.slot('zenitsu', 12345)"));
  await p.ev('T.finish(T.small()), 0'); const live = (await p.dump()).state;
  ok(await p.ev('resetGame()'), 'reset'); ok(!/[12]/.test((await p.dump()).state), 'blank'); eq((await p.ev("T.slot('zenitsu', 12345)")).state, null, 'and unsaved');
  const kept = await p.ev("listKept('zenitsu').map(k => unpackRec(k.rec).state)");
  ok(kept.includes(live) && kept.includes(was.state), 'both the stored and the live version were kept');
  await p.solo('castle'); ok(/[12]/.test((await p.dump()).state), 'other canvases are untouched');
});

// ---------- 3: sudoku givens ----------
journey('sudoku: givens cannot change', async env => {
  const p = await env.player('p').tab(); await p.solo('castle');
  const r = await p.ev(`(async () => { const z = ZONES[0], g = [...z.puzzle].findIndex(v => v), n = z.n, pl = players[0], out = {};
    const at = p => (z.y + (p / n | 0)) * GW + z.x + p % n, given = z.puzzle[g], other = given % n + 1;
    out.set = setZoneDigit(z, g, other, pl); cycleZone(z, g, 1, pl); moveCursorTo(pl, at(g)); T.key(String(other)); T.key('Delete'); padPrimary(pl); padSecondary(pl);
    out.after = z.entries[g] === given;
    // a code whose digits say otherwise
    const d = decodeCode(exportCode()); d.zones[0].fill(other); applyPayload(d, 'me'); out.imported = z.entries[g] === given; out.filled = [...z.entries].filter((v, p) => !z.puzzle[p] && v === other).length > 0;
    // and a save that does
    setZoneDigits(z, new Array(n * n).fill(other), 'me'); out.loaded = z.entries[g] === given;
    setZoneDigits(z, null); T.finish(z.region); out.done = regionDone[z.region]; const e = [...z.puzzle].findIndex(v => !v); out.solved = setZoneDigit(z, e, 0, pl); out.kept = z.entries[e] === z.solution[e];
    return out; })()`);
  eq(r, { set: false, after: true, imported: true, filled: true, loaded: true, done: true, solved: false, kept: true }, 'every way in');
});
journey('sudoku: digits survive tier switches', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); await p.ev("setDifficulty('inferno') || 0"); await p.ev("difficulty === DIFF_ORDER[4] ? 0 : setDifficulty(DIFF_ORDER[4])");
  const n = await p.ev('(() => { const z = ZONES[0]; let k = 0; for (let p = 0; p < z.n * z.n && k < 12; p++) if (!z.puzzle[p]) { setZoneDigit(z, p, z.solution[p], players[0]); k++; } return k; })()');
  const mine = "ZONES[0].entries.filter((v, p) => v && !ZONES[0].puzzle[p]).length", all = await p.ev('ZONES[0].entries.join()'), done = await p.ev('regionDone[ZONES[0].region]');
  await p.ev('setDifficulty(DIFF_ORDER[0])'); await p.settle(); await p.reload(); await p.solo('castle');
  await p.ev('setDifficulty(DIFF_ORDER[4])');
  if (!done) { eq(await p.ev(mine), n, 'digits under givens came back'); eq(await p.ev('ZONES[0].entries.join()'), all, 'exactly'); }
});

journey('sudoku: covered digits outlive undo and reopening', async env => {
  const p = await env.player('p').tab(), look = () => p.ev('JSON.stringify(ZONES.map(z => [...z.entries]))'), top = 'DIFF_ORDER[4]', low = 'DIFF_ORDER[0]';
  await p.solo('castle'); await p.ev(`difficulty === ${top} ? 0 : setDifficulty(${top})`);
  // a wrong digit and a right one on squares the easy tier prints, in one plot; another plot solved outright on the easy tier
  await p.ev(`(() => { const z = ZONES[0], e = Object.assign({}, z); genSudoku(e, mulberry32(SEED + z.x * 131 + z.y * 977), DIFF[${low}]); const q = [...z.puzzle.keys()].filter(p => !z.puzzle[p] && e.puzzle[p]); setZoneDigit(z, q[0], z.solution[q[0]] % z.n + 1, players[0]); setZoneDigit(z, q[1], z.solution[q[1]], players[0]); T.q = q; })()`);
  const hard = await look();
  await p.ev(`setDifficulty(${low})`); await p.ev('T.stitch(1, 70); undo(players[0]), 0'); await p.ev(`setDifficulty(${top})`); eq(await look(), hard, 'after an undo on the easier tier');
  await p.ev(`setDifficulty(${low})`); await p.ev('(() => { const z = ZONES[1]; for (let q = 0; q < z.n * z.n; q++) if (!z.puzzle[q]) setZoneDigit(z, q, z.solution[q], players[0]); })()');
  eq(await p.ev('regionDone[ZONES[1].region]'), true, 'the second plot is solved'); ok((await p.settle()).ok, 'saved');
  await p.reload(); await p.ev(`setDefaultDifficulty(${top}), 0`); await p.solo('castle'); eq(await p.ev(`difficulty === ${top}`), true, 'reopened on the harder tier');
  eq(JSON.parse(await look())[0], JSON.parse(hard)[0], 'their own digits, right and wrong, and none of the printed ones'); eq(await p.ev('regionDone[ZONES[1].region]'), true, 'a solved plot stays solved');
  await p.ev('T.stitch(1, 90), 0'); await p.settle(); await p.reload(); await p.solo('castle'); eq([JSON.parse(await look())[0], await p.ev('regionDone[ZONES[1].region]')], [JSON.parse(hard)[0], true], 'and once more after a save');
});
journey('save: leaving while auto-solve runs', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); await p.ev('T.stitch(3), 0'); ok((await p.settle()).ok, 'saved');
  await p.ev('T.loop = applySolveStep; applySolveStep = () => { if ((T.steps = (T.steps || 0) + 1) <= 5) T.loop(); }; startSolve(regionDone.map((_, r) => r)), 0'); await p.until('T.steps > 5', 8000, 'a few steps');
  const seen = (await p.dump()).state; eq(await p.ev('solving'), true, 'still at it'); await p.reload(); await wait(1500); await p.solo('castle'); eq((await p.dump()).state, seen, 'what was on screen is there');
});

// ---------- 4, 8: versus ----------
journey('versus: local match leaves the save alone', async env => {
  const p = await settled(env, 'player'); await p.ev('T.stitch(3), 0'); const live = await p.dump();
  await p.ev("startPvpLocal(2, 'regions', 5)"); await p.until('pvpLive()', 15000);
  const before = await progress(p); eq(before['proverbs2-zenitsu-s12345-v3'], live.state, 'pending stitches were stored first');
  eq(await p.ev("[/[12]/.test(T.dump().state), PVP.claim.length === REG_COUNT, players.length, PVP.seats.join()]"), [false, true, 1, 'L0'], 'a blank board with room for every region');
  await p.ev('T.finish(T.small()); T.hide(); T.sleep(500)'); await p.until('PVP.scores.L0 && PVP.scores.L0.regions === 1', 5000, 'the claim');
  eq(await progress(p), before, 'nothing is stored during it');
  await p.ev('endSession()'); await p.until('editsOpen() && !PVP.active'); const now = await p.dump();
  for (const k of ['map', 'seed', 'diff', 'state', 'zones', 'pic', 'owner']) eq(now[k], live[k], 'back (' + k + ')');
  ok(Math.abs(now.time - live.time) < 1500, 'and the clock did not run'); eq(await progress(p), before, 'records');
  // no match unless the pending work could be stored
  await p.ev("T.stitch(2); window.__set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (/-v3/.test(k)) throw new DOMException('full', 'QuotaExceededError'); return __set.call(this, k, v); }, startPvpLocal(2, 'full', 1)");
  eq(await p.ev('[PVP.active, coop, BOARD.owner]'), [false, false, 'solo'], 'the match does not start');
});
async function match(env, guests, cfg){
  const h = await settled(env, 'host'), g = []; for (let k = 0; k < guests; k++) g.push(await env.player('guest' + k).tab());
  await h.ev('openPvpLobby(' + JSON.stringify(Object.assign({ mode: 'online', guests }, cfg)) + ')');
  await h.ev("chosenTransport = () => PeerNet(); PeerNet = (o => () => { const n = o(), c = n.connect; n.connect = a => c(a.role === 'host' ? { role: 'host', roomId: 'room' } : a); return n; })(PeerNet); pvpLobbyAdvance(), 0");
  await h.until("online && onlineRole === 'host'");
  return { h, g };
}
const enter = p => p.ev("startNet(PeerNet(), 'join', 'room', () => {}, () => {}), 0");
journey('versus: online race, slow guest, late joiner', async env => {
  const { h, g } = await match(env, 2, { rule: 'regions', target: 1 }), own = await progress(h);
  const slow = await settled(env, 'late'), lateOwn = await progress(slow);
  await enter(g[0]); await g[0].until('PVP.active && BOARD.owner === "match"', 20000);
  await g[1].ev("regenClues = (o => (a, b) => setTimeout(() => o(a, b), 2500))(regenClues), 0"); await enter(g[1]);
  eq(await h.until("peerCount() === 2 && Object.keys(PVP.ready).length > 0 && { ready: Object.keys(PVP.ready).length, off: document.getElementById('pvpLobbyStart').disabled }", 15000), { ready: 1, off: true }, 'not before everyone in the room is ready');
  await h.until('Object.keys(PVP.ready).length === 2', 20000); await wait(2500); await h.ev('pvpLobbyAdvance()');
  const t0 = Date.now(); await enter(slow); await slow.until("T.toasts.some(t => /already started/.test(t))", 30000, 'the late joiner to be turned away'); env.note = 'turned away after ' + (Date.now() - t0) + ' ms';
  eq(await progress(slow), lateOwn, 'who still has their own things'); ok(await slow.ev('editsOpen() && BOARD.owner === "solo"'), 'and board');
  for (const p of [h, ...g]) await p.until('pvpLive()', 8000, 'the start');
  const at = []; for (const p of [h, ...g]) at.push(await p.ev('performance.timeOrigin + PVP.startAt'));
  ok(Math.max(...at) - Math.min(...at) < 60, 'started together (' + at.map(t => Math.round(t - at[0])).join(', ') + ' ms apart)');
  eq(await g[1].ev("T.dump().state === '0'.repeat(N) && currentMap"), 'zenitsu', 'on a blank copy of the canvas');
  await g[1].ev('T.finish(T.small()), 0');
  for (const p of [h, ...g]) await p.until("PVP.phase === 'over'", 8000, 'the result');
  const id = env.bus.idOf(g[1]);
  eq([await h.ev('PVP.result.winner'), await g[0].ev('PVP.result.winner'), await g[1].ev('PVP.result.winner')], [id, id, 'me'], 'everyone sees the same winner');
  ok(!env.bus.log.some(t => ['apply', 'edit', 'snapshot', 'cursor'].includes(t)), 'no board or cursor crossed the wire');
  await h.ev('endSession()'); await h.until('editsOpen() && BOARD.owner === "solo"'); eq(await progress(h), own, 'the host’s own records');
});
journey('versus: a claimant who leaves takes the countdown along', async env => {
  const { h, g } = await match(env, 2, { rule: 'full' }); for (const p of g) await enter(p);
  await h.until('Object.keys(PVP.ready).length === 2', 30000); await h.ev('pvpLobbyAdvance()'); await h.until('pvpLive()', 10000);
  const [a, b] = g.map(p => env.bus.idOf(p));
  // b finishes just after a, who had finished first, is gone; the host's own earlier finish is still on its way
  eq(await h.ev(`(async () => { const t = performance.now(); pvpClaim(${JSON.stringify(a)}, t); await T.sleep(700); pvpPeerGone(${JSON.stringify(a)}); pvpClaim(${JSON.stringify(b)}, t + 700);
    await T.sleep(800); const early = PVP.phase; pvpClaim('me', t + 650); await T.sleep(700); return [early, PVP.phase, PVP.result && PVP.result.winner]; })()`), ['live', 'over', 'me'], 'a full wait after the new first claim');
});
journey('versus: one tile decides it, and a draw is a draw', async env => {
  for (const extra of [1, 0]) {
    const e = Object.assign({}, env, { bus: new env.bus.constructor() }); e.player = n => { const p = env.player(n); p.env = e; return p; };
    const { h, g } = await match(e, 1, { rule: 'timed', target: 7 });
    await enter(g[0]); await h.until('Object.keys(PVP.ready).length === 1', 20000); await g[0].ev('PVP.target = 6'); await h.ev('PVP.target = 6; pvpLobbyAdvance()');   // a short match, for both
    for (const p of [h, g[0]]) await p.until('pvpLive()', 8000);
    await h.ev('T.stitch(10), 0'); await g[0].ev('T.stitch(' + (10 + extra) + '), 0');
    for (const p of [h, g[0]]) await p.until("PVP.phase === 'over'", 15000, 'the whistle');
    eq([await h.ev('PVP.result.winner'), await g[0].ev('PVP.result.winner')], extra ? [e.bus.idOf(g[0]), 'me'] : [null, null], extra ? 'a lead of one tile' : 'level');
    await h.ev('T.put(T.free(1)[0], 1)'); eq(await h.ev('PVP.result.scores.me.tiles'), 10, 'nothing counts after it');
  }
});
journey('versus: a busy start still ends on time for both', async env => {
  const { h, g } = await match(env, 1, { rule: 'timed', target: 7 });
  // every answer to the guest's clock is slow while it waits, as on a device still catching its breath
  await h.ev("netSendTo = (o => (to, type, d) => type === 'pvp-pong' && PVP.phase === 'lobby' ? setTimeout(() => o(to, type, d), 1600) : o(to, type, d))(netSendTo), 0");
  await enter(g[0]); await h.until('Object.keys(PVP.ready).length === 1', 20000); await g[0].until('pvpBestRtt < 5000', 8000);
  const off = await g[0].ev('pvpBestRtt'); ok(off > 1500, 'a poor reading to begin with: ' + off); await g[0].ev('PVP.target = 3'); await h.ev('PVP.target = 3; pvpLobbyAdvance()');
  for (const p of [h, g[0]]) await p.until('pvpLive()', 8000);
  const when = p => p.ev('(() => { const o = Date.now() - performance.now(); return [o + PVP.startAt, o + PVP.endsAt]; })()'), a = await when(h), b = await when(g[0]), d = Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
  env.note = 'clocks ' + Math.round(d) + ' ms apart'; ok(d < 150, 'both start and end together: ' + Math.round(d) + ' ms apart');
  await g[0].until("PVP.phase === 'over'", 15000, 'the result');
});

// ---------- 7: co-op order ----------
journey('co-op: conflicting marks end the same everywhere', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(), b = await env.player('b').tab(), all = [h, a, b];
  await h.solo('castle'); await h.ev('T.stitch(20), 0'); await host(h, 2); await join(a); await join(b);
  const [i, j, k] = await h.ev('T.free(3, 40)');
  env.bus.hold(m => m.t === 'data' && (m.d.type === 'edit' || m.d.type === 'apply'));
  await a.ev(`T.put(${i}, 1); T.put(${j}, 1); 0`); await b.ev(`T.put(${i}, 2); T.put(${k}, 2); 0`); await h.ev(`T.put(${j}, 2); 0`);
  eq([await a.ev(`shownCell(${i})`), await a.ev(`state[${i}]`), await b.ev(`shownCell(${i})`)], [1, 0, 2], 'each sees their own at once, unconfirmed');
  env.bus.release();
  const quiet = async () => { const t = Date.now(); for (const p of [a, b]) await p.until('!coPend.size', 30000, 'confirmations'); env.note = 'confirmed in ' + (Date.now() - t) + ' ms'; await h.ev('T.sleep(200)'); await a.until('coRev === ' + await h.ev('coRev')); await b.until('coRev === ' + await h.ev('coRev')); };
  await quiet(); await same(h, a, 'a agrees'); await same(h, b, 'b agrees');
  const who = async (p, c) => { const o = await p.ev(`cellOwner[${c}]`); return o === 'me' ? (p === h ? 'host' : p.player.name) : o === env.bus.idOf(a) ? 'a' : o === env.bus.idOf(b) ? 'b' : p === h ? o : 'host'; };
  for (const c of [i, j, k]) { const w = await who(h, c); eq([await who(a, c), await who(b, c)], [w, w], 'and on who placed it'); }
  // random play from everyone at once
  await Promise.all(all.map((p, n) => p.ev(`(async () => { let s = ${n + 1}; for (let q = 0; q < 60; q++) { s = s * 16807 % 2147483647; const c = 200 + s % 60; if (zoneOf[c] < 0) T.put(c, s % 3); if (q % 9 === 8) undo(players[0]); if (q % 25 === 24) clearErrors(); await T.sleep(5); } })()`)));
  await quiet(); await same(h, a, 'after a scramble, a'); await same(h, b, 'after a scramble, b');
});
journey('co-op: a stroke does not follow the player home', async env => {
  const h = await env.player('host').tab(), g = await settled(env, 'guest'), own = (await g.ev("T.slot('zenitsu', 12345)")).state; await h.solo('zenitsu', 12345); await host(h); await join(g);
  const [i, j] = await g.ev("(() => { fitView(); const v = players[0].view, a = []; for (let i = 0; i < N; i++) { const x = v.x + (i % GW + .5) * v.s, y = v.y + ((i / GW | 0) + .5) * v.s; if (x > 500 && y > 300 && x < innerWidth - 300 && y < innerHeight - 150 && cellOpen(i) && cellOpen(i + 6) && !state[i] && picrossOf[i] < 0) a.push(i); } return [a[0], a[0] + 6]; })()");
  const at = i => g.ev('(() => { const v = players[0].view; return { x: v.x + (' + i + ' % GW + .5) * v.s, y: v.y + ((' + i + ' / GW | 0) + .5) * v.s }; })()'), mouse = (type, p, b) => g.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: b, clickCount: 1 });
  await mouse('mousePressed', await at(i), 1); ok(await g.ev('!!players[0].drag'), 'painting'); env.bus.vanish(h); await g.until("BOARD && BOARD.owner === 'solo' && editsOpen()", 20000, 'their own canvas'); await mouse('mouseMoved', await at(j), 1); await mouse('mouseReleased', await at(j), 0); await wait(700);
  eq((await g.dump()).state, own, 'untouched on screen'); eq((await g.ev("T.slot('zenitsu', 12345)")).state, own, 'and in storage');
});
journey('co-op: keeping a board waits for the last tiles', async env => {
  const h = await env.player('host').tab(), g = await env.player('guest').tab(); await h.solo('castle'); await host(h); await join(g); env.bus.hold(m => m.t === 'data' && m.d.type === 'edit');
  const i = await g.ev('T.free(1, 40)[0]'); await g.ev('T.put(' + i + ', 1), 0'); eq(await g.ev('keepSharedBoard()'), false, 'not without them'); env.bus.release(); await g.until('!coPend.size', 8000, 'the host to confirm');
  ok(await g.ev('keepSharedBoard()'), 'kept'); eq((await g.ev("T.slot('castle')")).state[i], '1', 'with the last tile');
});
journey('co-op: the host takes the version of another tab', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(); await h.solo('castle'); await h.ev('T.stitch(5), 0'); ok((await h.settle()).ok, 'saved'); const h2 = await h.player.tab(); await h2.solo('castle');
  await host(h); await join(a); await h2.ev('T.stitch(3, 60), 0'); ok((await h2.settle()).ok, 'the other tab saves'); await h.ev('T.stitch(2, 90), 0'); eq((await h.settle()).why, 'conflict', 'a clash');
  await h.ev('resolveConflict(false)'); eq((await h.dump()).state, (await h2.dump()).state, 'the host shows it'); await a.until('T.dump().state === ' + JSON.stringify((await h.dump()).state), 8000, 'the guest to show it too');
  const i = await a.ev('T.free(1, 40)[0]'); await a.ev('T.put(' + i + ', 1), 0'); await h.until('state[' + i + '] === 1', 5000, 'and play goes on'); await h.ev('T.stitch(1, 70), 0'); await a.until('coRev === ' + await h.ev('coRev'), 5000); await same(h, a, 'both alike');
});
journey('co-op: no edit is taken while the host changes versions', async env => {
  const h = await settled(env, 'host'), o = await h.player.tab(), g = await env.player('g').tab(); await o.solo('zenitsu'); await h.ev('syncFromStore = () => {}, 0');
  await host(h); await join(g); await o.ev('T.stitch(4), 0'); await o.settle(); const A = (await o.dump()).state;
  await h.ev('T.stitch(2, 60), 0'); eq((await h.settle()).why, 'conflict', 'a conflict'); const i = (await g.ev('T.free(1, 90)'))[0];
  // the lock is slow to come free, and the guest goes on stitching
  await o.ev("(() => { navigator.locks.request('proverbs2:' + BOARD.key, () => new Promise(r => { T.free1 = r; })); })(), 0"); await o.until('!!T.free1');
  await h.ev('T.done = false; resolveConflict(false).then(() => { T.done = true; }), 0'); await wait(200); await g.ev(`T.put(${i}, 1), 0`); await g.until('!coPend.size', 5000, 'an answer to the guest');
  eq(await h.ev(`state[${i}]`), 0, 'not taken'); eq(await g.ev(`shownCell(${i})`), 0, 'and not shown as if it were'); await o.ev('T.free1(), 0'); await h.until('T.done && editsOpen()', 20000);
  eq((await h.dump()).state, A, 'the chosen version'); await g.until('T.dump().state === ' + JSON.stringify(A), 8000, 'the guest to get it'); await g.ev(`T.put(${i}, 1), 0`); await h.until(`state[${i}] === 1`, 5000, 'and play to go on'); await same(h, g, 'both boards');
});
journey('co-op: leaving while the board is being kept', async env => {
  const h = await env.player('host').tab(), g = await settled(env, 'guest'), o = await g.player.tab(); await h.solo('fighters'); await h.ev('T.stitch(5), 0'); await host(h); await join(g); const home = await g.ev('HOME');
  await o.ev("(() => { navigator.locks.request('proverbs2:' + saveKeyFor('fighters', mapDef('fighters').seed), () => new Promise(r => { T.free1 = r; })); })(), 0"); await o.until('!!T.free1');
  await g.ev('T.kept = null; keepSharedBoard().then(r => { T.kept = r; }), 0'); await wait(200); await g.ev('leaveOnline(), 0'); await g.until('editsOpen() && BOARD.owner === "solo"', 20000); await o.ev('T.free1(), 0');
  await g.until('T.kept !== null', 10000); ok(await g.ev('T.kept'), 'it is kept'); eq(await g.ev('HOME'), home, 'their own canvas is still the one to come back to');
});
journey('co-op: joining from the menu keeps the usual difficulty', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(); await h.solo('castle'); await h.ev("setDifficulty('hard')"); await host(h); await join(a); eq(await a.ev('difficulty'), 'hard', 'the host’s tier'); await a.ev('leaveOnline()'); eq(await a.ev('difficulty'), 'medium', 'and back');
});
journey('co-op: a guest who leaves is gone for everyone', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(), b = await env.player('b').tab();
  await h.solo('castle'); await host(h, 2); await join(a); await join(b); const id = env.bus.idOf(b);
  await b.ev("netSend('cursor', { cell: 30, view: { x: 0, y: 0, s: 8 } }), 0"); await a.until(`!!coopPeers['${id}']`, 5000, 'a to see b');
  // only the host may say so
  await b.ev("netSend('left', { pid: hostPid }), 0"); await wait(300); ok(await a.ev('online && guestLive()'), 'a guest cannot send others away');
  await b.ev('leaveOnline(), 0'); await a.until(`!coopPeers['${id}']`, 5000, 'b to be gone for a'); ok(await a.ev('online && guestLive()'), 'a plays on');
  const i = await a.ev('T.free(1, 40)[0]'); await a.ev(`T.put(${i}, 1), 0`); await h.until(`state[${i}] === 1`, 5000, 'and still reaches the host');
});
journey('co-op: a guest that is behind catches up before it keeps anything', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(); await h.solo('castle'); await host(h); await join(a);
  const [i, j] = await h.ev('T.free(2)'); let n = 0;
  env.bus.hold(m => m.t === 'data' && ((m.d.type === 'apply' && !n++) || m.d.type === 'snapshot')); await h.ev(`T.put(${i}, 1); T.put(${j}, 1); 0`); await a.until('coBehind', 5000, 'the gap');
  eq(await a.ev('keepSharedBoard()'), false, 'not kept while tiles are missing'); eq(await a.ev("readSlot(BOARD.key).state"), null, 'nothing stored');
  env.bus.held.q = env.bus.held.q.filter(m => m.d.type === 'snapshot'); env.bus.release(); await a.until(`!coBehind && state[${i}] === 1 && state[${j}] === 1`, 8000, 'the board'); await same(h, a, 'caught up');
  ok(await a.ev('keepSharedBoard()'), 'then it is'); eq((await a.ev('readSlot(BOARD.key)')).state, (await h.dump()).state, 'whole');
});
journey('co-op: more edits during a load than a guest can hold', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(); await h.solo('castle'); await host(h);
  await a.ev("regenClues = (o => (x, y) => setTimeout(() => o(x, y), 3000))(regenClues); startNet(PeerNet(), 'join', 'room', () => {}, () => {}), 0");
  await a.until('switching && onlineRole === "join"', 15000, 'the load'); const c = await h.ev('T.free(3, 100)');
  await h.ev(`T.put(${c[0]}, 1), 0`); await a.until('coWaiting.length === 1', 5000);
  await a.ev("T.fill = coWaiting; coWaiting = new Proxy(T.fill, { get: (t, k) => k === 'length' && !T.up ? NET_MAX_PENDING : t[k] }), 0");   // full, as far as the game can tell
  await h.ev(`T.put(${c[1]}, 1), 0`); await a.until('coMissed', 5000, 'an edit without room'); await a.ev('T.up = true, 0');
  await a.until('guestLive() && editsOpen()', 20000, 'the board'); await a.until(`state[${c[1]}] === 1`, 8000, 'the edit there was no room for'); await same(h, a, 'both boards');
});
journey('co-op: a code that leads nowhere', async env => {
  const p = await settled(env, 'player'), was = await progress(p);
  await p.ev("chosenTransport = () => PeerNet(); document.getElementById('joinCode').value = 'npxs-nobody'; document.getElementById('btnJoinGo').click(), 0");
  await p.until("/Check the code/.test(document.getElementById('onlineJoinStatus').textContent)", 5000, 'to be told'); eq(await p.ev('[!!net, online, onlineRole]'), [false, false, null], 'and nothing left open');
  await p.ev('T.stitch(3), 0'); ok((await p.settle()).ok, 'their own canvas still saves'); ok(JSON.stringify(await progress(p)) !== JSON.stringify(was), 'with the new marks');
});
journey('co-op: late joiner, then Clear errors', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(), b = await env.player('b').tab();
  await h.solo('castle'); await host(h, 2); await join(a);
  const c = await h.ev('T.free(6)');
  await h.ev(`for (const i of [${c.slice(0, 2)}]) T.put(i, 3 - T.right(i)); 0`); await a.ev(`for (const i of [${c.slice(2, 4)}]) T.put(i, 3 - T.right(i)); 0`);
  await h.until('wrong.size === 4', 5000); await join(b);
  await b.ev(`T.put(${c[4]}, 3 - T.right(${c[4]})); 0`); await h.until('wrong.size === 5', 5000);
  eq((await b.dump()).owners.split(',').filter(o => o === 'me').length, 1, 'the newcomer owns only their own mark');
  await b.ev('clearErrors(), 0'); await h.until('wrong.size === 4', 5000, 'only the newcomer’s to go');
  await a.ev('clearErrors(), 0'); await h.until('wrong.size === 2', 5000, 'only a’s to go'); await a.ev('T.sleep(150)');
  await same(h, a, 'a'); await same(h, b, 'b');
  await a.ev('undo(players[0]), 0'); await h.until('wrong.size === 4', 5000, 'a can undo the sweep'); await b.until('wrong.size === 4', 5000);
});
journey('co-op: a lost message, an older game, a fixed tier', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(), b = await settled(env, 'old');
  await h.solo('castle'); await host(h, 2); await join(a);
  const [i, j] = await h.ev('T.free(2)');
  env.bus.hold(m => m.t === 'data' && m.d.type === 'apply'); await h.ev(`T.put(${i}, 1); 0`); await wait(200); env.bus.held.q.length = 0; env.bus.release();
  await h.ev(`T.put(${j}, 1); 0`); await a.until(`state[${i}] === 1 && state[${j}] === 1`, 6000, 'the gap to be noticed and filled'); await same(h, a, 'caught up');
  // the request for the board gets lost as well, and nobody touches anything afterwards
  const [k, l] = await h.ev('T.free(2, 60)'), lose = async (type, act) => { env.bus.hold(m => m.t === 'data' && m.d.type === type); await act(); for (let t = Date.now(); !env.bus.held.q.length && Date.now() - t < 20000;) await wait(20); await wait(100); const n = env.bus.held.q.length; env.bus.held.q.length = 0; env.bus.release(); return n; };
  await lose('apply', () => h.ev(`T.put(${k}, 1); 0`)); ok(await lose('need-snapshot', () => h.ev(`T.put(${l}, 1); 0`)) > 0, 'the request was lost');
  await a.until(`state[${k}] === 1 && state[${l}] === 1`, 8000, 'the guest to ask again'); await same(h, a, 'caught up again');
  eq([await h.ev("setDifficulty('hard')"), await a.ev("setDifficulty('hard')")], [false, false], 'nobody changes the tier mid-session');
  const own = await progress(b); await b.ev("netEnvelope = (o => (t, d) => Object.assign(o(t, d), { compat: 7 }))(netEnvelope), 0"); await h.ev('netEnvelope = (o => (t, d) => Object.assign(o(t, d), { compat: 7 }))(netEnvelope), 0');
  await enter(b); await b.until("T.toasts.some(t => /Version mismatch/.test(t))", 8000, 'the mismatch to be reported');
  eq(await progress(b), own, 'and nothing of theirs changed'); await h.until('peerCount() === 1', 5000, 'the host to drop them');
});

// ---------- 9: imports ----------
journey('import: only whole, matching codes land', async env => {
  const p = await settled(env, 'player'), before = await progress(p), was = await p.dump();
  const code = await p.ev("exportCode()");
  const bend = f => p.ev(`(() => { const s = exportCode(), tag = 'NPXS3:', b = b64ToBytes(s.slice(tag.length)); const r = (${f})(b); return tag + bytesToB64(r || b); })()`);
  const L = 3 + 'zenitsu'.length + 4;
  const bad = { 'wrong size': await bend(`b => { b[${L} + 1] ^= 4; }`), 'cut short': await bend('b => b.slice(0, b.length - 40)'), 'one byte extra': await bend('b => Uint8Array.from([...b, 0])'),
    'an impossible tile': await bend('b => { b[b.length - 9] = 255; }'), 'wrong plot count': await bend(`b => { b[${L} + 4] ^= 1; }`), 'not a code': 'hello', 'empty': '' };
  for (const [k, c] of Object.entries(bad)) { const r = await p.ev('importCode(' + JSON.stringify(c) + ')'); eq(r.ok, false, k); }
  eq((await p.ev("importCode((() => { const t = 'NPXS3:', b = [7, 2, 12, ...[...'days-gone-by'].map(c => c.charCodeAt(0)), 0, 0, 0, 1, 0, 9, 0, 9, 0, 0]; return t + bytesToB64(Uint8Array.from([...b, ...new Array(21).fill(0)])); })()).then(r => r, e => ({ ok: 'threw ' + e })), Promise.race([T.sleep(300).then(() => { const c = document.getElementById('btnUnlockCancel'); c && c.click(); return { ok: false }; })])")).ok, false, 'a cancelled unlock');
  eq(await progress(p), before, 'nothing was written'); eq((await p.dump()).state, was.state, 'nothing changed on screen');
  // a good one, onto a canvas with progress of its own
  await p.solo('castle'); const mine = (await p.dump()).state;
  const other = await env.player('friend').tab(); await other.solo('castle'); await other.ev('T.stitch(70); T.digit(), 0'); const theirs = await other.dump(), gift = await other.ev('exportCode()');
  await p.ev("window.__set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (/keep/.test(k)) throw new DOMException('full', 'QuotaExceededError'); return __set.call(this, k, v); }, 0");
  eq((await p.ev('importCode(' + JSON.stringify(gift) + ')')).ok, false, 'no room for the safety copy'); eq((await p.dump()).state, mine, 'so nothing happened');
  await p.ev('Storage.prototype.setItem = __set, 0');
  ok((await p.ev('importCode(' + JSON.stringify(gift) + ')')).ok, 'a good code'); eq([(await p.dump()).state, (await p.dump()).zones], [theirs.state, theirs.zones], 'its marks');
  eq((await p.ev("T.slot('castle')")).state, theirs.state, 'stored'); eq(await p.ev("listKept('castle').map(k => unpackRec(k.rec).state)"), [mine], 'what it replaced was kept');
  ok((await p.ev('importCode(' + JSON.stringify(code) + ')')).ok, 'a code for a custom weave'); eq([(await p.dump()).seed, (await p.dump()).state], [12345, was.state], 'round trip');
});
journey('import: a custom weave that could only be stored later', async env => {
  const f = await env.player('friend').tab(); await f.solo('castle'); ok(await f.ev('reweaveCanvas(4242)'), 'a weave'); await f.ev('T.stitch(20), 0'); const code = await f.ev('exportCode()'), marks = (await f.dump()).state;
  const p = await env.player('p').tab(); await p.solo('castle'); await p.ev('T.stitch(3), 0'); await p.settle();
  await p.ev("window.__set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (/-s4242/.test(k)) throw new DOMException('full', 'QuotaExceededError'); return __set.call(this, k, v); }, 0");
  eq((await p.ev('importCode(' + JSON.stringify(code) + ')')).ok, false, 'not stored'); eq(await p.ev("seedFor('castle') === 4242"), false, 'so the canvas still opens on the player’s own weave');
  await p.ev("Storage.prototype.setItem = __set; document.getElementById('btnSaveRetry').click(), 0"); await p.until("(T.slot('castle', 4242) || {}).state === " + JSON.stringify(marks), 8000, 'the retry');
  await p.until("readSeeds().castle === 4242", 3000, 'the weave to be recorded'); await p.reload(); await p.solo('castle'); eq([(await p.dump()).seed, (await p.dump()).state], [4242, marks], 'and it opens there');
});
journey('import: codes from every earlier format', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); await p.ev('T.stitch(50); T.digit(), 0'); await p.settle(); const want = await p.dump();
  for (const v of [3, 4, 5, 6]) {
    const code = await p.ev(`(() => { const b = b64ToBytes(exportCode().slice(6)), id = 'castle', o = 3 + id.length + 4, dims = [...b.slice(o, o + 5)]; let q = o + 5; const zs = q; for (const z of ZONES) q += 1 + ((z.n * z.n + 1) >> 1);
      const zones = [...b.slice(zs, q)], pics = [...b.slice(q, q + 1 + PICROSS.length)], rest = [...b.slice(q + 1 + PICROSS.length)], v = ${v}, d = b[1];
      const head = v === 3 ? [3, d, LEGACY_MAP_IDS.indexOf(id), GW, GH, ZONES.length] : v === 4 ? [4, d, LEGACY_MAP_IDS.indexOf(id), ...dims] : [v, d, id.length, ...[...id].map(c => c.charCodeAt(0)), ...dims];
      return SHARE_TAG + bytesToB64(Uint8Array.from([...head, ...zones, ...(v >= 6 ? pics : []), ...rest])); })()`);
    const r = await p.ev('importCode(' + JSON.stringify(code) + ')'); ok(r.ok, 'v' + v + ' imports (' + r.why + ')'); const now = await p.dump(); eq([now.state, now.zones, now.seed], [want.state, want.zones, want.seed], 'v' + v);
  }
});

// ---------- 10: undo ----------
journey('undo: gives tiles back to whoever had them', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(); await h.solo('castle');
  await h.ev("document.getElementById('btnUndo').click(), 0"); const [i, j] = await h.ev('T.free(2)');
  await h.ev(`T.put(${i}, 1), 0`); await h.ev("document.getElementById('btnUndo').click(), 0"); eq(await h.ev(`state[${i}]`), 0, 'the button, solo');
  await host(h); await join(a); const at = env.bus.idOf(a), z = await h.ev('T.digit()'); await h.ev(`T.put(${i}, 1); T.put(${j}, 1), 0`); await a.until(`state[${j}] === 1`);
  await a.ev(`T.put(${i}, 2), 0`); await h.until(`cellOwner[${i}] === ${JSON.stringify(at)}`); await a.ev(`T.put(${j}, 2), 0`); await h.until(`state[${j}] === 2`);
  await a.ev(`setZoneDigit(ZONES[0], ${z}, ZONES[0].solution[${z}] % ZONES[0].n + 1, players[0]), 0`); await h.until(`ZONES[0].owner[${z}] === ${JSON.stringify(at)}`);
  await a.ev('undo(players[0]), 0'); await h.until(`ZONES[0].owner[${z}] === 'me' && ZONES[0].entries[${z}] === ZONES[0].solution[${z}]`, 5000, 'the digit and its owner');
  await h.ev(`T.put(${j}, 0), 0`); await a.until(`state[${j}] === 0`);
  await a.ev('undo(players[0]), 0'); await a.ev('T.sleep(200)'); eq(await h.ev(`state[${j}]`), 0, 'a tile the host has since changed is left alone');
  await a.ev('undo(players[0]), 0'); await h.until(`cellOwner[${i}] === 'me' && state[${i}] === 1`, 5000, 'the tile goes back to the host'); await a.until(`cellOwner[${i}] === ${JSON.stringify('room')}`, 5000, 'on both sides');
});

// ---------- 5, 16: opening and timing ----------
journey('undo: step by step on one square', async env => {
  const h = await env.player('host').tab(), a = await env.player('a').tab(); await h.solo('castle'); await host(h, 1); await join(a);
  const [i, j, l] = await h.ev('T.free(3, 80)'), both = async (c, v, what) => { for (const p of [h, a]) await p.until(`!coPend.size && state[${c}] === ${v}`, 6000, what + ' (' + p.player.name + ')'); };
  for (const [p, c] of [[h, i], [a, j]]) {
    await p.ev(`T.put(${c}, 1); 0`); await both(c, 1, 'first'); await p.ev(`T.put(${c}, 2); 0`); await both(c, 2, 'second');
    await p.ev('undo(players[0]), 0'); await both(c, 1, 'one step back'); await p.ev('undo(players[0]), 0'); await both(c, 0, 'two steps back');
  }
  // there and back within one stroke, on top of an earlier one
  await h.ev(`coopActor = players[0]; pushUndo(); setCell(${l}, 1); pushUndo(); setCell(${l}, 2); setCell(${l}, 1); undo(players[0]); undo(players[0]); 0`); await both(l, 0, 'through a stroke that changed nothing');
  // a teammate’s change on top still blocks it; once they take it back, it no longer does
  await h.ev(`T.put(${l}, 1); 0`); await both(l, 1, 'the host'); await a.ev(`T.put(${l}, 2); 0`); await both(l, 2, 'the teammate');
  await h.ev(`T.put(${i}, 1); 0`); await both(i, 1, 'elsewhere'); await a.ev('undo(players[0]), 0'); await both(l, 1, 'the teammate takes it back');
  await h.ev('undo(players[0]), undo(players[0]), 0'); await both(l, 0, 'the host too'); await same(h, a, 'both boards');
  await h.ev(`T.put(${l}, 1); 0`); await both(l, 1, 'again'); await a.ev(`T.put(${l}, 2); 0`); await both(l, 2, 'and again'); await h.ev('undo(players[0]), 0'); await wait(500); await both(l, 2, 'a teammate’s newer mark is left alone');
  // digits
  const d = await h.ev("(() => { pushUndo(); const z = ZONES[0], q = [...z.puzzle].findIndex(v => !v); setZoneDigit(z, q, 1); setZoneDigit(z, q, 2); const s = [z.entries[q]]; undo(players[0]); s.push(z.entries[q]); undo(players[0]); s.push(z.entries[q]); return s; })()"); eq(d, [2, 1, 0], 'digits');
});
journey('quick open: Continue, reduced motion, the option', async env => {
  const p = await settled(env, 'player');
  const time = async setup => { await p.reload(); await p.ev(setup + ', 0'); return p.ev("(async () => { const t = performance.now(); await openBoard({ map: 'castle', quick: window.__q }); return Math.round(performance.now() - t); })()"); };
  const show = await time('window.__q = false'), quick = await time('window.__q = true'), opt = await time('window.__q = false, quickOpen = true');
  await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }); const calm = await time('window.__q = false');
  env.note = 'show ' + show + ' ms, quick ' + quick + ' / option ' + opt + ' / reduced motion ' + calm + ' ms';
  ok(Math.max(quick, opt, calm) < show * 0.7, 'quick is quicker: ' + env.note); eq(await p.ev('clueSource'), 'bake', 'from the shipped clues'); ok(/[12]/.test((await p.dump()).state), 'with the save on it');
}, { alone: true });
journey('timing: the menu shows the time just played', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); await p.ev('T.stitch(3); 0'); await p.settle(); await p.ev('T.stitch(2); timerBase += 125000; showMenu(), 0');
  await p.until("/2:0\\d/.test(document.getElementById('menuContinue').textContent)", 4000, 'the new time on Continue');
});
journey('timing: clock and win dialog', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); const run = 'timerStart >= 0', won = "document.getElementById('winModal').classList.contains('show')";
  eq(await p.ev(run), false, 'not before an edit'); await p.ev('T.digit(), 0'); eq(await p.ev(run), true, 'a digit starts it'); await p.ev('showMenu(), 0'); eq(await p.ev(run), false, 'the menu stops it'); await p.ev('hideMenu(), 0');
  const finish = "pushUndo(); for (let r = 0; r < REG_COUNT; r++) if (!regionDone[r]) { const z = zoneForRegion(r); if (z) { for (let q = 0; q < z.n * z.n; q++) if (!z.puzzle[q] && z.entries[q] !== z.solution[q]) commitEdits([], [[z.idx, q, z.solution[q], 'me']], 'me', null); } } commitEdits(Array.from({ length: N }, (_, i) => i).filter(i => zoneOf[i] < 0).map(i => [i, T.right(i), 'me']), [], 'me', null), 0";
  await p.ev(finish); eq([await p.ev('gameWon'), await p.ev(run)], [true, false], 'finished, clock stopped'); await p.ev('undo(players[0]), 0'); await wait(1500); eq([await p.ev('gameWon'), await p.ev(won)], [false, false], 'undo calls the dialog off');
  await p.ev(finish); await p.solo('fighters'); await wait(1300); eq(await p.ev(won), false, 'so does leaving');
  await p.solo('castle'); await wait(1300); eq([await p.ev('gameWon'), await p.ev(won)], [true, false], 'a finished canvas opens finished, without a fanfare');
  const t = (await p.dump()).time; await p.ev('T.put(5, 1), 0'); eq([await p.ev(run), (await p.dump()).time], [false, t], 'and its clock stays put');
});

journey('timing: play time outlives other tabs and a closed page', async env => {
  const a = await settled(env, 'player'), b = await a.player.tab(); await b.solo('zenitsu'); const stored = p => p.ev("saveMs(lsGet('proverbs2-zenitsu-s12345-v3-time'))");
  // the marks are saved, the clock runs on, and the other tab saves something
  await a.ev('T.stitch(1, 60), 0'); ok((await a.settle()).ok, 'A saved'); const t0 = await stored(a); await a.ev('timerStart -= 60000, 0');
  await b.until('T.dump().state === ' + JSON.stringify((await a.dump()).state), 5000, 'B to catch up'); await b.ev('T.stitch(1, 90), 0'); ok((await b.settle()).ok, 'B saved'); const state = (await b.dump()).state;
  await a.until('T.dump().state === ' + JSON.stringify(state), 5000, 'A to show it'); let t = await a.ev('timerTotal()'); ok(t >= t0 + 60000 && t < t0 + 75000, 'A keeps its minute: ' + t0 + ' -> ' + t);
  ok((await a.settle()).ok, 'stored'); t = await stored(a); ok(t >= t0 + 60000 && t < t0 + 80000, 'once: ' + t);
  // digits alone are progress too, and the other tab hears of them
  const q = await b.ev('T.digit()'); ok((await b.settle()).ok, 'B saved a digit'); await a.until(`ZONES[0].entries[${q}] === ZONES[0].solution[${q}]`, 5000, 'A to show the digit');
  // the page goes while nothing but the clock is pending, and cannot take the lock
  await b.close(); await a.ev('T.stitch(1, 120), 0'); { const r = await a.settle(); ok(r.ok, 'saved: ' + r.why); } const t1 = await stored(a), marks1 = (await a.dump()).state;
  await a.ev('timerStart -= 120000; withLock = () => new Promise(() => {}); 0'); await a.reload(); await a.until("!lsKeys(JOURNAL_PREFIX).length", 8000, 'the journal to be folded in'); const t2 = await stored(a);
  ok(t2 >= t1 + 120000 && t2 < t1 + 140000, 'two more minutes: ' + t1 + ' -> ' + t2); eq((await a.ev("T.slot('zenitsu', 12345)")).state, marks1, 'and the same marks');
  await a.solo('zenitsu'); await a.reload(); await wait(1500); eq(await stored(a), t2, 'nothing is counted twice');
});
journey('input: dialogs that are closed, stacked or scrolled', async env => {
  const p = await env.player('p').tab(), open = "dialogEls.filter(e => !e.classList.contains('show') && !e.inert).map(e => e.id)";
  eq(await p.ev(open), [], 'closed dialogs cannot be reached from the start');
  await p.ev("chosenPad = { connected: true, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false })) }, menuOpenGrid('solo'), pollPad(players[0], chosenPad, 1), menuEl.scrollTop = 400, 0"); const y = await p.ev('menuEl.scrollTop'); ok(y > 50, 'the grid scrolls: ' + y);
  await p.ev('pollPad(players[0], chosenPad, 20), pollPad(players[0], chosenPad, 40), 0'); eq(await p.ev('menuEl.scrollTop'), y, 'an idle controller leaves the page where it is');
  await p.solo('castle'); await p.ev("document.getElementById('shareModal').classList.add('show'); T.asked = lockPrompt('days-gone-by', null); T.sleep(150)"); eq(await p.ev("[topDialog().id, document.getElementById('unlockModal').inert, document.getElementById('shareModal').inert]"), ['unlockModal', false, true], 'the access code is asked in front of Share');
  await p.ev('lockClose(false); T.sleep(50)'); eq(await p.ev("[topDialog().id, document.getElementById('shareModal').inert]"), ['shareModal', false], 'Share comes back'); await p.ev("document.getElementById('shareModal').classList.remove('show'); T.sleep(50)"); eq(await p.ev(open), [], 'and none can be reached once closed');
});
journey('input: a controller starts from where the player is', async env => {
  const p = await env.player('p').tab(); await p.ev("T.pad = (b, ax) => { const gp = { connected: true, axes: [ax || 0, 0, 0, 0], buttons: Array.from({ length: 17 }, (_, k) => ({ pressed: k === b, value: 0 })) }; players[0].padPrev = []; pollPad(players[0], gp, performance.now()); }, players[0].padActive = true, 0");
  await p.solo('castle'); const mid = await p.ev('cellAt(paneW(players[0]) / 2, paneH(players[0]) / 2, players[0].view)');
  await p.ev('T.pad(-1), 0'); eq(await p.ev('players[0].cursor'), mid, 'the middle of the view, at once');
  const i = await p.ev('T.free(1, 70)[0]'); await p.ev(`players[0].cursor = ${i}; T.pad(padMap.light), 0`); eq(await p.ev(`state[${i}]`), 1, 'the button stitches');
  await p.ev('undo(players[0]), 0'); eq([await p.ev(`state[${i}]`), await p.ev('players[0].cursor')], [0, i], 'undo leaves the cursor where it is'); await p.ev('T.pad(padMap.light), 0'); eq(await p.ev(`state[${i}]`), 1, 'ready to go again');
});

// ---------- 6: drawing ----------
const PIX = "(() => { const c = document.createElement('canvas'); c.width = cvs.width; c.height = cvs.height; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(cvs, 0, 0); return g.getImageData(0, 0, c.width, c.height).data; })()";
journey('drawing: an edit made while the view moves', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); await p.ev('fitView(), needsDraw = true, T.sleep(200)'); await p.ev('needsDraw = true, T.sleep(200)');
  const i = await p.ev('T.free(1, 900)[0]'); await p.ev('T.x = players[0].view.x, players[0].view.x += 40, T.put(' + i + ', 1), needsDraw = true, draw(performance.now()), players[0].view.x = T.x, needsDraw = true, T.sleep(300)');
  const shot = 'Array.from(' + PIX + ').reduce((h, v) => (h * 31 + v) | 0, 7)', cached = await p.ev(shot); await p.ev('boardGen++, needsDraw = true, T.sleep(300)'); eq(cached, await p.ev(shot), 'it is in the picture');
});
journey('drawing: cached panes equal a full repaint', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); await p.ev('T.stitch(60); T.digit(); T.finish(T.small()), 0'); await wait(1300);
  const diff = scene => p.ev(`(async () => { startLoop = () => {}; const now = performance.now(); ${scene}; const real = paneLayers; T.real = T.real || real;
    draw(now); draw(now); draw(now); const used = !!paneLayers(0, players[0].view, now, 0, 0, innerWidth, innerHeight); const a = ${PIX};
    paneLayers = () => null; draw(now); const b = ${PIX}; paneLayers = real;
    let worst = 0, n = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > 6) n++; if (d > worst) worst = d; } return { used, worst, share: n / a.length }; })()`);
  const scenes = { 'at rest': '0', 'hovering': "players[0].lastInput = 'mouse'; players[0].hoverCell = 2000", 'an edit': 'T.put(T.free(1, 300)[0], 1)', 'a digit': 'T.digit(); players[0].selZ = 0; players[0].selP = 0',
    'zoomed in': "zoomCenter(3); players[0].viewAnim = null", 'over a patch': 'players[0].hoverCell = PICROSS[0].cells[0]', 'fractional pan': 'players[0].view.x += 0.37; players[0].view.y += 0.61', 'theme': 'applyTheme(140, false)' };
  for (const [k, s] of Object.entries(scenes)) { const r = await diff(s); ok(r.used, k + ': the cache is used'); ok(r.share < 0.0005, k + ': ' + JSON.stringify(r)); }
  // the big changes, each drawn once before so the layers exist
  for (const [k, s] of Object.entries({ 'undo': 'undo()', 'a tier switch': "await setDifficulty('hard')", 'clearing errors': 'T.put(T.free(1, 900)[0], 3 - T.right(T.free(1, 900)[0])); draw(now); draw(now); clearErrors()', 'a saved board put back': 'await flushSave(); T.stitch(9); draw(now); draw(now); replaySave()', 'a reset': 'await resetGame()', 'an earlier version': "await restoreKept(listKept('castle')[0].key)", 'a reweave': 'await reweaveCanvas(31)' })) {
    const r = await diff('fitView(); players[0].viewAnim = null; draw(now); draw(now); ' + s + '; players[0].viewAnim = null; regionDoneAt.fill(0)'); ok(r.used, k + ': the cache is used'); ok(r.share < 0.0005, k + ': ' + JSON.stringify(r));
  }
  // an edit repaints a patch of the cached layers, not the lot
  const patch = await diff("draw(now); draw(now); T.put(T.free(1, 500)[0], 2); T.put(T.free(1, 520)[0], 1)"); ok(patch.share < 0.0005, 'patched: ' + JSON.stringify(patch));
});
journey('drawing: hover frames on the largest canvas', async env => {
  const p = await env.player('p').tab(); await p.solo('silver-steel');
  const r = await p.ev(`(async () => { const run = async () => { const t = []; for (let k = 0; k < 40; k++) { players[0].lastInput = 'mouse'; players[0].hoverCell = 5000 + k * 7; const s = performance.now(); draw(s); ctx.getImageData(0, 0, 1, 1); t.push(performance.now() - s); await T.sleep(0); } t.sort((a, b) => a - b); return { mid: +t[20].toFixed(1), slow: +t[37].toFixed(1) }; };
    const cached = await run(), real = paneLayers; paneLayers = () => null; const full = await run(); paneLayers = real; return { cached, full }; })()`);
  env.note = 'hover median ' + r.cached.mid + ' ms (95%: ' + r.cached.slow + '), full repaint ' + r.full.mid + ' ms (' + r.full.slow + ')'; ok(r.cached.mid < r.full.mid * 0.6, 'cheaper than a repaint: ' + env.note);
}, { alone: true });

// ---------- 11: input ----------
journey('input: nothing reaches a covered board', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); const i = (await p.ev('T.free(1, 50)'))[0];
  await p.ev(`players[0].lastInput = 'mouse'; players[0].hoverCell = ${i}; T.key('z'), 0`); eq(await p.ev(`state[${i}]`), 1, 'Z stitches'); await p.ev("T.key('z', { ctrlKey: true }), 0"); eq(await p.ev(`state[${i}]`), 0, 'Ctrl+Z undoes');
  await p.ev("showMenu(), T.sleep(50)"); await p.ev("T.key('z'); T.key('x'); T.key('h'); T.key('z', { ctrlKey: true }), 0"); eq([await p.ev(`state[${i}]`), await p.ev('hintCell')], [0, -1], 'not under the menu');
  eq(await p.ev("[cvs.inert, document.getElementById('hud').inert, document.getElementById('menuScreen').inert, document.getElementById('menuScreen').contains(document.activeElement)]"), [true, true, false, true], 'which makes the rest inert, and has the focus'); await p.ev('hideMenu(), T.sleep(50)');
  await p.ev("document.getElementById('btnHelpLegend').focus(), document.getElementById('btnHelpLegend').click(), T.sleep(50)");
  eq(await p.ev("[document.getElementById('helpModal').contains(document.activeElement), cvs.inert]"), [true, true], 'a dialog takes the focus'); await p.ev("T.key('Escape'), T.sleep(50)");
  eq(await p.ev('[document.activeElement.id, cvs.inert]'), ['btnHelpLegend', false], 'and gives it back');
});
journey('input: a dialog ends the stroke under way', async env => {
  const p = await env.player('p').tab(); await p.solo('castle');
  const at = await p.ev("(() => { const pl = players[0]; pl.view.s = 20; pl.view.x = -20 * 10; pl.view.y = -20 * 10; const r = localPaneRect(pl), out = []; for (let y = 20; y < 34 && out.length < 4; y++) { out.length = 0; for (let x = 14; x < 40 && out.length < 4; x++) { const i = y * GW + x; if (cellOpen(i)) out.push([i, r.x + pl.view.x + x * 20 + 10, r.y + pl.view.y + y * 20 + 10]); else out.length = 0; } } return out; })()");
  const mouse = (type, k) => p.send('Input.dispatchMouseEvent', { type, x: at[k][1], y: at[k][2], button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }), marked = () => p.ev('[' + at.map(a => a[0]) + '].map(i => state[i] ? 1 : 0)');
  await mouse('mousePressed', 0); await mouse('mouseMoved', 1); eq(await marked(), [1, 1, 0, 0], 'the drag stitches');
  await p.ev("document.getElementById('mistakeModal').classList.add('show'), 0"); await mouse('mouseMoved', 2); eq(await marked(), [1, 1, 0, 0], 'nothing under the dialog');
  await p.ev("document.getElementById('mistakeModal').classList.remove('show'), 0"); await mouse('mouseMoved', 3); eq(await marked(), [1, 1, 0, 0], 'and it does not pick up again by itself'); await mouse('mouseReleased', 3);
});
journey('input: a drag from a finished region is its own undo step', async env => {
  const p = await env.player('p').tab(); await p.solo('castle');
  for (const mode of ['solo', 'co-op']) {
    if (mode === 'co-op') await host(p);
    // a finished region with nothing to say, and an open square beside it
    const [c, n, x] = await p.ev(`(() => { const quiet = r => !(MAP_QUOTES[currentMap] || {})[r], rs = Array.from({ length: REG_PIX }, (_, r) => r).filter(r => quiet(r) && !regionDone[r]).sort((a, b) => regionPlots[a].length - regionPlots[b].length || regionCells[a].length - regionCells[b].length);
      const r = T.finish(rs[0]), c = regionCells[r].find(i => i % GW < GW - 1 && regionOf[i + 1] !== r && cellOpen(i + 1) && zoneOf[i + 1] < 0); const x = T.free(1, 900)[0]; T.put(x, 1);
      const pl = players[0]; pl.viewAnim = null; pl.view.s = 20; pl.view.x = 300 - 20 * (c % GW); pl.view.y = 300 - 20 * (c / GW | 0); return [c, c + 1, x]; })()`);
    ok(c >= 0, 'a place to try it'); const q = await p.ev('(() => { const r = localPaneRect(players[0]); return [r.x + 310, r.y + 310]; })()');
    const mouse = (type, dx) => p.send('Input.dispatchMouseEvent', { type, x: q[0] + dx, y: q[1], button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    await mouse('mousePressed', 0); await mouse('mouseMoved', 20); await mouse('mouseReleased', 20); eq(await p.ev(`[state[${n}], state[${x}]]`), [1, 1], mode + ': the drag stitches');
    await p.ev('undo(players[0]), 0'); eq(await p.ev(`[state[${n}], state[${x}]]`), [0, 1], mode + ': one undo takes the drag and nothing before it');
  }
});
journey('input: playing with the keyboard alone', async env => {
  const p = await env.player('p').tab(); await p.solo('castle'); await p.ev('cvs.focus(), 0'); const say = () => p.ev("document.getElementById('boardLive').textContent");
  const i = (await p.ev('T.free(1, 700)'))[0]; await p.ev(`moveCursorTo(players[0], ${i - 1}); T.key('ArrowRight'), 0`); eq(await p.ev('players[0].cursor'), i, 'an arrow moves one square'); ok(/Column \d+, row \d+\. (Clue \d|No clue)\. Blank\. Region \d+/.test(await say()), 'read out: ' + await say());
  await p.ev("T.key('x'), 0"); eq(await p.ev(`state[${i}]`), 2, 'X'); ok(/Dark/.test(await say()), await say()); await p.ev("T.key('x'), 0"); eq(await p.ev(`state[${i}]`), 0, 'X again');
  await p.ev("T.key('z'), 0"); eq(await p.ev(`state[${i}]`), 1, 'Z'); await p.ev("T.key('Delete'), 0"); eq(await p.ev(`state[${i}]`), 0, 'Delete clears a tile');
  const [at, v, q] = await p.ev('(() => { const z = ZONES[0], p = [...z.puzzle].findIndex(v => !v); return [(z.y + (p / z.n | 0)) * GW + z.x + p % z.n, z.solution[p], p]; })()');
  await p.ev(`moveCursorTo(players[0], ${at}); T.key('${v}'), 0`); eq(await p.ev(`ZONES[0].entries[${q}]`), v, 'a digit'); ok(/Sudoku/.test(await say()), await say()); await p.ev("T.key('Delete'), 0"); eq(await p.ev(`ZONES[0].entries[${q}]`), 0, 'Delete');
});
journey('input: touch', async env => {
  const p = await env.player('p').tab(); await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 2, mobile: true }); await p.solo('silver-steel');
  ok(await p.ev('(() => { fitView(); const v = players[0].view; return v.s < 3 && GW * v.s <= innerWidth; })()'), 'the whole canvas fits a phone');
  await p.ev('zoomCenter(8); players[0].viewAnim = null, T.sleep(50)'); ok(await p.ev('players[0].view.s >= 8'), 'and zooms back in');
  const pt = i => p.ev(`(() => { const v = players[0].view; return { x: v.x + (${i} % GW + .5) * v.s, y: v.y + ((${i} / GW | 0) + .5) * v.s }; })()`), touch = (type, pts) => p.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
  const [i, j] = await p.ev("(() => { const v = players[0].view, a = []; for (let i = 0; i < N; i++) { const x = v.x + (i % GW + .5) * v.s, y = v.y + ((i / GW | 0) + .5) * v.s; if (x > 100 && x < 300 && y > 350 && y < 500 && cellOpen(i) && cellOpen(i + 1) && picrossOf[i] < 0) a.push(i); } return [a[0], a[0] + 1]; })()");
  const a = await pt(i), b = await pt(j); await touch('touchStart', [a]); await touch('touchEnd', []); eq(await p.ev(`state[${i}]`), 1, 'a tap');
  await touch('touchStart', [a]); await touch('touchMove', [b]); await touch('touchEnd', []); eq(await p.ev(`[state[${i}], state[${j}]]`), [0, 1], 'a drag'); await p.ev('undo(), 0'); eq(await p.ev(`[state[${i}], state[${j}]]`), [1, 0], 'one undo takes the whole drag');
  const n = await p.ev("T.dump().state"); await touch('touchStart', [a]); await touch('touchStart', [a, { x: a.x + 80, y: a.y + 80 }]); await touch('touchMove', [{ x: a.x - 20, y: a.y - 20 }, { x: a.x + 120, y: a.y + 120 }]); await touch('touchEnd', []); await wait(250);
  eq(await p.ev('T.dump().state'), n, 'a pinch stitches nothing');
});

// ---------- 15: caches ----------
journey('cache: custom weave, damaged records, trimming', async env => {
  const p = await env.player('p').tab({ q: '' }); await p.solo('castle'); ok(await p.ev('reweaveCanvas(4242)'), 'reweave'); eq(await p.ev('clueSource'), 'fresh', 'generated once');
  const want = await p.ev("[Array.from(sol.subarray(0, N)).join(''), Array.from(clue.subarray(0, N)).join()]"); const board = "[Array.from(sol.subarray(0, N)).join(''), Array.from(clue.subarray(0, N)).join()]";
  await p.until('bcacheHas(clueCacheKey())', 5000); await p.reload(); await p.solo('castle'); eq(await p.ev('clueSource'), 'cache', 'then restored'); eq(await p.ev(board), want, 'the same board');
  // the whole thing woven here, without the worker, is byte for byte the same
  await p.ev("sampleImage(mapImgCache.castle), weaveTexture(), capturePicBase(), 0"); eq(await p.ev("(() => { for (const z of PICROSS) shapePicross(z, DIFF_ORDER[picTier[z.idx]]); return Array.from(sol.subarray(0, N)).join(''); })()"), want[0], 'worker and main thread agree');
  // a clue set that lost its clues must not pass for one that has none
  await p.ev("bcacheGet(clueCacheKey()).then(r => bcachePut(Object.assign(r, { buf: new Int8Array(N).fill(-1).buffer })))"); await p.reload(); await p.solo('castle'); eq(await p.ev('clueSource'), 'fresh', 'an emptied record is refused'); eq(await p.ev(board), want, 'and rebuilt');
  await p.ev("(async () => { for (let k = 0; k < 20; k++) for (const kind of ['sol', 'clue', 'pic']) await bcachePut({ key: kind + '|castle|' + k, kind, map: 'castle', at: k, buf: new ArrayBuffer(8) }); await bcacheTrim(); })()");
  eq(await p.ev("bcacheTx('readonly', st => st.getAllKeys()).then(async () => { const db = await bcacheOpen(); return new Promise(r => { const q = db.transaction(BCACHE_STORE).objectStore(BCACHE_STORE).getAllKeys(); q.onsuccess = () => { const n = {}; for (const k of q.result) { const t = k.split('|')[0]; n[t] = (n[t] || 0) + 1; } r([n.clue, n.sol, n.pic]); }; }); })"), [12, 12, 12], 'the oldest go, of every kind');
  ok(await p.ev("bcacheHas(clueCacheKey())"), 'not the one in use');
});

// ---------- upgrades ----------
journey('upgrade: saves made by the previous release', async env => {
  const pl = env.player('player'), o = await pl.tab({ bare: true });
  await o.goto(env.url + '/' + env.old + '?nowork=1'); await o.until("typeof menuPlay === 'function' && document.getElementById('menuScreen').classList.contains('show')", 20000);
  // play it as it was played: two canvases, a weave, patches, digits, finished regions
  const play = (map, seed, n) => `(async () => { MENU.mode = 'solo'; menuPlay('${map}'); const up = async () => { for (let k = 0, held = 0; k < 500 && held < 8; k++) { held = generated && !GEN.active && currentMap === '${map}' && ZONES[0].puzzle && REG_COUNT === regionDone.length ? held + 1 : 0; await T.sleep(50); } if (!ZONES[0].puzzle || !generated || GEN.active) throw new Error('not ready: ' + [generated, GEN.active, currentMap, ZONES.length, REG_COUNT, regionDone.length, T.toasts]); }; await up(); ${seed ? `reweaveCanvas(${seed}); await T.sleep(200); await up();` : ''}
    for (let i = 0, k = 0; i < N && k < ${n}; i += 3) if (zoneOf[i] < 0 && picrossOf[i] < 0) { setCell(i, sol[i] ? 1 : 2); k++; } setCell(PICROSS[0].cells[1], 2); const z = ZONES[0]; for (let q = 0, k = 0; q < z.n * z.n && k < 3; q++) if (!z.puzzle[q]) { setZoneDigit(z, q, z.solution[q]); k++; }
    const r = Array.from({ length: REG_PIX }, (_, r) => r).sort((a, b) => regionCells[a].length - regionCells[b].length)[0]; for (const i of regionCells[r]) setCell(i, sol[i] ? 1 : 2);
    timerBase += ${n} * 1000; saveNow(); return { state: Array.from(state.subarray(0, N)).join(''), zones: JSON.stringify(ZONES.map(z => Array.from(z.entries))), done: regionDone.map(Number).join(''), sol: Array.from(sol.subarray(0, N)).join(''), clue: Array.from(clue.subarray(0, N)).join(), diff: difficulty, time: timerTotal() }; })()`;
  const was = { castle: await o.ev(play('castle', 0, 120)), silver: await o.ev(play('silver-steel', 0, 300)), weave: await o.ev(play('castle', 555, 80)) };
  // what that release really left behind, before any of our code has run
  for (const [w, key] of [[was.castle, 'proverbs2-castle-v3'], [was.silver, 'proverbs2-silver-steel-v3'], [was.weave, 'proverbs2-castle-s555-v3']]) w.left = await o.ev('localStorage.getItem(' + JSON.stringify(key) + ')');
  for (const k in was) eq(was[k].left, was[k].state, 'the old release itself stored ' + k);
  const quotes = await o.ev("localStorage.getItem('proverbs2-quotes')"); await o.close(); env.pages.length = 0;
  const p = await pl.tab(), look = async w => { const d = await p.dump(); eq([d.state, d.zones, d.done, d.diff], [w.state, w.zones, w.done, w.diff], 'marks on ' + d.map + ' ' + d.seed); eq(await p.ev("[Array.from(sol.subarray(0, N)).join(''), Array.from(clue.subarray(0, N)).join()]"), [w.sol, w.clue], 'the very same puzzle'); ok(Math.abs(d.time - w.time) < 3000, 'time ' + d.time + ' / ' + w.time); };
  await p.solo('castle'); eq((await p.dump()).seed, 555, 'the weave they were on'); await look(was.weave); ok(await p.ev('reweaveCanvas(null)'), 'back to the original'); await look(was.castle); await p.solo('silver-steel'); await look(was.silver);
  eq(await p.ev("localStorage.getItem('proverbs2-quotes')"), quotes, 'quote history'); eq(await p.ev("listKept('').map(k => k.map + ': ' + k.why)"), [], 'no old save was taken for an unreadable one');
  // and the older release can still read what this one writes
  await p.ev('T.stitch(4), 0'); await p.settle(); const now = await p.dump(); await p.goto(env.url + '/' + env.old + '?nowork=1'); await p.until("typeof menuPlay === 'function' && document.getElementById('menuScreen').classList.contains('show')", 20000);
  const back = await p.ev("(async () => { MENU.mode = 'solo'; menuPlay('silver-steel'); for (let k = 0; k < 400 && !(generated && !GEN.active); k++) await T.sleep(50); return [Array.from(state.subarray(0, N)).join(''), JSON.stringify(ZONES.map(z => Array.from(z.entries)))]; })()"); eq(back, [now.state, now.zones], 'an older tab reads it back');
}, { upgrade: true });
