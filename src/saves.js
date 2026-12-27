// ============================================================
//  SAVES — the only code that writes a player's progress
// ============================================================
// BOARD (declared with the game state) says which canvas the marks in state[]
// belong to and who owns them:
//   { map, seed, key, owner, base, time, edits, saved, trouble }
//   owner 'solo'  — the player's own canvas: this module may store it
//         'guest' — a friend's board, on loan for a co-op session
//         'match' — versus scratch work
//         'none'  — a board whose stored save we could not read or set aside
// It is null from the moment a switch starts replacing the board until the new
// one is ready. Every write goes to BOARD.key, captured when the board became
// ready. Nothing here looks at currentMap, the seed table, or the connection, so
// a switch, a reweave or a disconnect cannot redirect a write to another canvas.
//
// A save is committed under a Web Lock shared by every tab, and only if storage
// still holds exactly what this board was last read from or written to (`base`).
// If another tab (of any version) has written in between, both versions are kept
// and the player chooses. Closing a page cannot wait for a lock, so it writes the
// pending edits to a slot of its own (a "journal"), which the next page load folds
// in under the same rules.
//
// The per-canvas keys are exactly the ones every earlier release used, so older
// saves load as they are and an older tab can still read ours.
const SLOT_FIELDS = [['state', ''], ['zones', '-plots'], ['pic', '-pic'], ['time', '-time'], ['pct', '-pct'], ['done', '-done']];
const JOURNAL_PREFIX = 'proverbs2-pending-';   // + tab id + '|' + slot key
const KEEP_PREFIX = 'proverbs2-keep-';         // + map + '|' + seed + '|' + stamp: earlier versions, never auto-deleted
const TAB_ID = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const PREV_TAB_ID = (() => {
  try { const p = sessionStorage.getItem('proverbs2-tab'); sessionStorage.setItem('proverbs2-tab', TAB_ID); return p; } catch (e) { return null; }
})();

function lsGet(k){ try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsKeys(prefix){
  const out = [];
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(prefix)) out.push(k); } } catch (e) {}
  return out;
}
function saveMs(raw){ const t = parseInt(raw, 10); return t >= 0 ? t : 0; }

// ---------- locks ----------
let locksOK = typeof navigator !== 'undefined' && !!(navigator.locks && navigator.locks.request);
let lockChain = Promise.resolve();
const lockWait = ms => new Promise(r => setTimeout(r, ms));
// A lock alone is not enough. Browsers hand it to the next tab at once, but pass
// localStorage changes between tabs on another road, so that tab can still read what
// was there BEFORE the last holder wrote. So every holder numbers its writes: the
// number goes into localStorage as its last write, and into the name of a second lock
// that it keeps ("mark"). Locks are always up to date in every tab, so the next holder
// reads the highest number there and waits until localStorage has caught up with it:
// changes arrive in order, so everything written before the number is there too.
const SYNC_PREFIX = 'proverbs2-sync-';
const SYNC_HOLD_MS = 150, SYNC_WAIT_MS = 5000;
// Put there when the page opens: while it can be read, a number that is missing is on its
// way; once it is gone, the site's data was wiped and the number will never come.
const SYNC_HERE = SYNC_PREFIX + 'here';
function markHere(){ try { if (lsGet(SYNC_HERE) === null) localStorage.setItem(SYNC_HERE, '1'); } catch (e) {} }
markHere();
const asking = new Set();          // lock requests of this page that have not been granted yet
const myMarks = {};                // name -> lets go of the mark this tab holds for it
const markLock = name => 'proverbs2:mark:' + name + '#';
const seenMark = name => parseInt(lsGet(SYNC_PREFIX + name), 10) || 0;
async function lastMark(name){
  const pre = markLock(name);
  let top = 0;
  for (const l of (await navigator.locks.query()).held || []) if (l.name.startsWith(pre)) top = Math.max(top, parseInt(l.name.slice(pre.length), 10) || 0);
  return top;
}
// with the lock held: wait until this tab sees all that the last holder wrote.
// Returns the last number used, or -1 if the writes did not come: what this tab reads is
// known to be old then, and nothing may be stored on the strength of it.
async function seeLastWrites(name){
  const want = await lastMark(name).catch(() => 0);
  if (seenMark(name) < want) {
    let seen = null;
    const arrived = new Promise(r => { seen = () => { if (seenMark(name) >= want) r(); }; });
    addEventListener('storage', seen);
    seen();                        // it may have come in between
    await Promise.race([arrived, lockWait(SYNC_WAIT_MS)]);
    removeEventListener('storage', seen);
    if (seenMark(name) < want && lsGet(SYNC_HERE) !== null) return -1;
    markHere();
  }
  return Math.max(want, seenMark(name));
}
// …and before letting go: leave the number the next holder will look for
async function markWrites(name, n){
  let left = false;
  try { localStorage.setItem(SYNC_PREFIX + name, String(n)); left = seenMark(name) === n; } catch (e) {}
  if (!left) { await lockWait(SYNC_HOLD_MS); return; }
  const before = myMarks[name];
  await new Promise((res, rej) => {
    navigator.locks.request(markLock(name) + n, () => { res(); return new Promise(r => { myMarks[name] = r; }); }).catch(rej);
  });
  if (before) before();
}
// Run the synchronous `fn` while no other tab is inside the same name, on storage as
// the last one left it. Resolves to fn's result, or { ok:false, why:'busy' } if the
// lock never came free.
async function withLock(name, fn){
  if (locksOK) {
    let ran = false;
    const ask = new AbortController(), tooLong = setTimeout(() => ask.abort(), 8000);
    asking.add(ask);
    try {
      return await navigator.locks.request('proverbs2:' + name, { signal: ask.signal }, async () => {
        asking.delete(ask);
        const n = await seeLastWrites(name);
        if (n < 0) return { ok: false, why: 'busy' };
        ran = true;
        try { return fn(); } finally { await markWrites(name, n + 1).catch(() => lockWait(SYNC_HOLD_MS)); }
      });
    } catch (e) {
      if (ran) throw e;
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { ok: false, why: 'busy' };
      locksOK = false;   // refused here (some file:// contexts): use the storage lease from now on
    } finally { clearTimeout(tooLong); asking.delete(ask); }
  }
  const p = lockChain.then(() => leaseLock(name, fn));
  lockChain = p.catch(() => {});
  return p;
}
// Fallback where Web Locks do not exist (browsers from before 2022): a short lease in
// localStorage, claimed, then confirmed after a pause for a competing claim to show,
// and kept for another so that the writes arrive. Pauses, so good odds, not certainty.
async function leaseLock(name, fn){
  const k = 'proverbs2-lock-' + name;
  for (let tries = 0; tries < 120; tries++) {
    let held = null;
    try { held = JSON.parse(lsGet(k) || 'null'); } catch (e) {}
    if (!held || !(held.until > Date.now()) || held.until > Date.now() + 10000) {
      const mine = JSON.stringify({ tab: TAB_ID, n: tries, until: Date.now() + 8000 });
      try { localStorage.setItem(k, mine); } catch (e) { return fn(); }   // storage refuses writes: fn's own write will report it
      await lockWait(100);
      if (lsGet(k) === mine) {
        try { return fn(); } finally { await lockWait(SYNC_HOLD_MS); try { localStorage.removeItem(k); } catch (e) {} }
      }
    }
    await lockWait(25 + Math.random() * 25);
  }
  return { ok: false, why: 'busy' };
}
// Held for as long as this page lives, so another tab can tell whether the page
// that left a journal behind is really gone.
let letGoOfTab = null;
if (locksOK) { try { navigator.locks.request('proverbs2:tab-' + TAB_ID, () => new Promise(r => { letGoOfTab = r; })).catch(() => {}); } catch (e) {} }
// ⚠ A page on its way out must not wait for a lock: the browser would grant it to a page
// that no longer runs, and keep every other tab from saving until it has cleaned up,
// ten seconds later. So the requests are withdrawn, and the journal speaks for this page.
function leaveLocks(){
  for (const a of asking) a.abort();
  asking.clear();
  if (letGoOfTab) letGoOfTab();
}

// ---------- one canvas's stored record ----------
function readSlot(key){ const s = {}; for (const [f, sfx] of SLOT_FIELDS) s[f] = lsGet(key + sfx); return s; }
// time and the menu summaries are not part of a save's identity
function sameSlot(a, b){ return !!a && !!b && a.state === b.state && a.zones === b.zones && a.pic === b.pic; }
function slotHash(s){
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  const str = [s.state, s.zones, s.pic].map(v => v === null || v === undefined ? '~' : v).join('|');
  for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
// Write a whole record, reading every key back. If any part does not land, put
// back what was there. Call with the slot's lock held.
function putSlot(key, rec){
  const old = readSlot(key);
  let error = null;
  for (const [f, sfx] of SLOT_FIELDS) {
    try {
      localStorage.setItem(key + sfx, rec[f]);
      if (localStorage.getItem(key + sfx) !== rec[f]) throw new Error('the browser did not keep the save');
    } catch (e) { error = e; break; }
  }
  if (!error) return { ok: true };
  let restored = true;
  // backwards: a later field may be standing in the room an earlier one needs again
  for (const [f, sfx] of SLOT_FIELDS.slice().reverse()) {
    try {
      if (localStorage.getItem(key + sfx) === old[f]) continue;
      if (old[f] === null) localStorage.removeItem(key + sfx); else localStorage.setItem(key + sfx, old[f]);
      if (localStorage.getItem(key + sfx) !== old[f]) restored = false;
    } catch (e) { restored = false; }
  }
  return { ok: false, why: 'write', error, restored };
}

// regionDone as a compact '0'/'1' string, one char per region id (REG_COUNT long).
// The menu grid reads it back per map (doneKey) to paint the revealed art on a
// card thumbnail without generating that map's board.
function doneMaskStr(){
  let s = '';
  for (let r = 0; r < REG_COUNT; r++) s += regionDone[r] ? '1' : '0';
  return s;
}
// the live board as a stored record. `pic` is the tier each picross patch is
// shaped at, so a reload rebuilds the exact patches these marks were made against.
function captureBoard(){
  return {
    state: Array.from(state.subarray(0, N)).join(''),
    zones: JSON.stringify([...ZONES.map(z => Array.from(z.entries || [])), digitNote()]),
    pic: Array.from(picTier.subarray(0, PICROSS.length)).join(''),
    time: String(timerTotal()),
    pct: String(boardPercent()),
    done: doneMaskStr(),
  };
}

// The last element of the digits record, which older releases skip over: the tier
// it was written at, and the player's digits that this tier prints a given over.
function digitNote(){
  const note = { t: DIFF_ORDER.indexOf(difficulty) };
  if (ZONES.some(z => z.hid && z.hid.some(Boolean))) note.hid = ZONES.map(z => Array.from(z.hid || []));
  return note;
}
function restoreDigits(ze){
  const note = ze[ZONES.length], tier = note && DIFF_ORDER[note.t];
  ZONES.forEach((z, k) => {
    if (!Array.isArray(ze[k])) { setZoneDigits(z, null); return; }   // damaged; the record was set aside whole
    setZoneDigits(z, ze[k], 'me');
    if (!tier || ze[k].length !== z.n * z.n) return;
    let was = z.puzzle;            // what was printed when these were saved
    if (tier !== difficulty) { const old = Object.assign({}, z); genSudoku(old, mulberry32(SEED + z.x * 131 + z.y * 977), DIFF[tier]); was = old.puzzle; }
    const under = note.hid && note.hid[k] || [], legal = v => (v | 0) > 0 && (v | 0) <= z.n ? v | 0 : 0;
    z.hid = Uint8Array.from(z.puzzle, (given, p) => given ? legal(was[p] === 0 ? ze[k][p] : under[p]) : 0);
    // A square that was printed then and is open now goes back to what the player had
    // in it, not to the printed answer. A plot they had solved stays solved.
    if (ze[k].every((v, p) => v === z.solution[p])) return;
    for (let p = 0; p < z.n * z.n; p++) {
      if (was[p] === 0 || z.puzzle[p] !== 0) continue;
      z.entries[p] = legal(under[p]);
      if (z.owner) z.owner[p] = z.entries[p] ? 'me' : null;
    }
  });
}

// ---------- packed copies (journals and earlier versions) ----------
function packRec(rec){
  const p = { z: rec.zones, p: rec.pic, t: rec.time, c: rec.pct, d: rec.done };
  const s = rec.state;
  if (s !== null && s !== undefined && /^[012]*$/.test(s)) {
    const b = new Uint8Array((s.length + 3) >> 2);
    for (let i = 0; i < s.length; i++) b[i >> 2] |= (s.charCodeAt(i) - 48) << ((i & 3) * 2);
    p.n = s.length; p.s = bytesToB64(b);
  } else p.raw = s === undefined ? null : s;
  return p;
}
function unpackRec(p){
  if (!p || typeof p !== 'object') return null;
  let st = null;
  if (typeof p.s === 'string') {
    const b = b64ToBytes(p.s), n = p.n | 0;
    if (!b || n < 0 || b.length !== ((n + 3) >> 2)) return null;
    const a = new Array(n);
    for (let i = 0; i < n; i++) a[i] = (b[i >> 2] >> ((i & 3) * 2)) & 3;
    st = a.join('');
  } else st = p.raw === undefined ? null : p.raw;
  const str = v => v === undefined ? null : v;
  return { state: st, zones: str(p.z), pic: str(p.p), time: str(p.t), pct: str(p.c), done: str(p.d) };
}

// ---------- earlier versions ----------
// Whatever an import, a reset, a kept co-op board or a conflict would replace is
// copied here first, and the copy is read back before anything is replaced. These
// are only ever deleted by the player.
function listKept(map){
  const out = [];
  for (const key of lsKeys(KEEP_PREFIX + (map ? map + '|' : ''))) {
    try { const k = JSON.parse(lsGet(key)); if (k && k.map && k.rec) out.push(Object.assign({ key }, k)); } catch (e) {}
  }
  return out.sort((a, b) => b.at - a.at);
}
function keepCopy(map, seed, rec, why){
  const packed = packRec(rec), body = JSON.stringify(packed.s === undefined ? packed.raw : packed.s) + packed.z + packed.p;
  for (const k of listKept(map))
    if (k.seed === seed && JSON.stringify(k.rec.s === undefined ? k.rec.raw : k.rec.s) + k.rec.z + k.rec.p === body) return { ok: true, key: k.key };
  const key = KEEP_PREFIX + map + '|' + seed + '|' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const text = JSON.stringify({ v: 1, at: Date.now(), why, map, seed, diff: difficulty, rec: packed });
  try {
    localStorage.setItem(key, text);
    if (localStorage.getItem(key) !== text) throw new Error('the browser did not keep the copy');
    return { ok: true, key };
  } catch (error) {
    try { localStorage.removeItem(key); } catch (e) {}
    return { ok: false, why: 'write', error };
  }
}
function recHasMarks(rec){
  if (!rec) return false;
  if (rec.state !== null && /[^0]/.test(rec.state)) return true;
  return rec.zones !== null && /[1-9]/.test(rec.zones);
}

// ---------- the board on screen ----------
let saveTimer = null;
function newBoard(owner){
  return { map: currentMap, seed: SEED, key: saveKeyFor(currentMap, SEED), owner,
           base: null, time: 0, edits: 0, saved: 0, trouble: null };
}
function boardOwned(){ return !!BOARD && BOARD.owner === 'solo'; }
function boardDirty(b){ return !!b && b.owner === 'solo' && b.edits !== b.saved; }
// true while the player may change the board on screen
function editsOpen(){ return generated && !!BOARD && !switching && !GEN.active; }

// Store the pending edits and play time of board `b`. Call with its lock held.
function commitBoard(b){
  const cur = readSlot(b.key), edits = b.edits, mine = timerTotal();
  const time = saveMs(cur.time) + Math.max(0, mine - b.time);   // another tab may have banked time of its own
  if (boardDirty(b)) {
    const rec = captureBoard();
    if (!sameSlot(cur, b.base) && !sameSlot(cur, rec)) return { ok: false, why: 'conflict' };
    rec.time = String(time);
    const w = putSlot(b.key, rec);
    if (!w.ok) return w;
    b.base = rec; b.saved = edits;
    if (b.onStored) { const f = b.onStored; b.onStored = null; f(); }
  } else if (time > saveMs(cur.time) && cur.state !== null) {
    try {
      localStorage.setItem(b.key + '-time', String(time));
      if (localStorage.getItem(b.key + '-time') !== String(time)) throw new Error('the browser did not keep the time');
    } catch (error) { return { ok: false, why: 'write', error, restored: true }; }
  } else return { ok: true };
  timerBase += time - mine;
  b.time = time;
  dropJournal(b);             // here, not later: a journal left beside its own save would count the time twice
  return { ok: true };
}
// Store everything pending on the player's own board. Resolves { ok } once the
// write has been verified, or { ok:false, why } with both versions intact.
function flushSave(){
  clearTimeout(saveTimer); saveTimer = null;
  const b = BOARD;
  if (!b || b.owner !== 'solo') return Promise.resolve({ ok: true });
  if (!boardDirty(b) && timerTotal() <= b.time) return Promise.resolve({ ok: true });
  return withLock(b.key, () => (BOARD === b && b.owner === 'solo') ? commitBoard(b) : { ok: true })
    .catch(error => ({ ok: false, why: 'write', error, restored: true }))
    .then(r => {
      if (r.ok) clearSaveTrouble(b);
      else if (BOARD === b && b.owner === 'solo') {
        writeJournal(b); setSaveTrouble(b, r);
        if (r.why === 'busy' && !pageLeft) { clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 1000); }   // it comes free by itself
      }
      return r;
    });
}
// note one change to the player's own board and store it shortly after
function scheduleSave(){
  if (!boardOwned()) return;   // a loan, a match, or no board at all: nothing here is ours to store
  BOARD.edits++;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 400);
}

// Does a record of the right size hold anything loadSave() would have to skip?
function slotUnread(slot){
  if (slot.state !== null && /[^012]/.test(slot.state)) return true;
  if (!slot.zones) return false;
  let ze = null;
  try { ze = JSON.parse(slot.zones); } catch (e) {}
  if (!Array.isArray(ze)) return true;
  const fits = (e, n) => Array.isArray(e) && (!e.length || (e.length === n * n && e.every(v => Number.isInteger(v) && v >= 0 && v <= n)));
  return ze.some((e, k) => k < ZONES.length ? e !== null && !fits(e, ZONES[k].n) : Array.isArray(e) && e.some(Boolean));
}
// Restore a canvas's stored progress onto the freshly built board, and remember
// exactly what was read: a later save is allowed only over that.
function loadSave(){
  const b = BOARD, slot = readSlot(b.key);
  b.base = slot; b.time = saveMs(slot.time);
  timerBase = b.time; timerStart = -1; timerShown = '';
  const alien = slot.state !== null && slot.state.length !== N;   // not a record of this board
  if (alien || slotUnread(slot)) {
    // What cannot be shown must not be overwritten by the next stitch, so the whole
    // record is set aside first; if even that fails, this board is not saved.
    if (!keepCopy(b.map, b.seed, slot, 'A save this version could not read').ok) {
      b.owner = 'none';
      coopNote('The saved progress for this canvas could not be read, so it has been left untouched and nothing new will be saved over it.', null, null);
      return;
    }
    coopNote('Part of the saved progress for this canvas could not be read. The original is safe: see Save or share → Earlier versions.', null, null);
    if (alien) return;
  }
  const s = slot.state;
  if (s) for (let i = 0; i < N; i++) {
    if (zoneOf[i] >= 0) continue;
    const v = s.charCodeAt(i) - 48;
    state[i] = v === 1 || v === 2 ? v : 0;
    cellOwner[i] = state[i] !== 0 ? 'me' : null;   // resumed marks are mine
    if (state[i] !== 0 && (state[i] === 1) !== (sol[i] === 1)) wrong.add(i);
  }
  let ze = [];
  try { ze = JSON.parse(slot.zones || '[]'); } catch (e) {}
  if (Array.isArray(ze)) restoreDigits(ze);
}
// Fill a sudoku plot from stored or imported digits. The printed givens are the
// puzzle, never the player's: they always come from zone.puzzle.
function setZoneDigits(zone, digits, owner){
  const NN = zone.n * zone.n, ok = !!digits && digits.length === NN;
  zone.entries = zone.puzzle.slice(); zone.owner = null; zone.rev = null; zone.hid = null;
  if (!ok) return;
  for (let p = 0; p < NN; p++) {
    const v = digits[p] | 0;
    if (zone.puzzle[p] !== 0 || v < 1 || v > zone.n) continue;
    zone.entries[p] = v;
    if (owner) { if (!zone.owner) zone.owner = new Array(NN).fill(null); zone.owner[p] = typeof owner === 'function' ? owner(p) : owner; }
  }
}
// The menu reads two summaries (%, unlocked regions) without building the board.
// Bring them up to date for a save that predates them. Never creates a save.
function persistMenuSummary(){
  const b = BOARD;
  if (!boardOwned() || b.base === null || b.base.state === null) return;
  withLock(b.key, () => {
    if (BOARD !== b || boardDirty(b) || !sameSlot(readSlot(b.key), b.base)) return;
    try {
      localStorage.setItem(b.key + '-pct', String(boardPercent()));
      localStorage.setItem(b.key + '-done', doneMaskStr());
    } catch (e) {}
  }).catch(() => {});
}

// ---------- journals: what a closing page leaves behind ----------
function journalKey(b){ return JOURNAL_PREFIX + TAB_ID + '|' + b.key; }
// The marks if any are pending, and the play time since the last save either way.
function writeJournal(b){
  if (BOARD !== b || b.owner !== 'solo') return true;
  const add = Math.max(0, timerTotal() - b.time);
  if (!boardDirty(b) && !add) return true;
  const text = JSON.stringify({ v: 1, tab: TAB_ID, at: Date.now(), key: b.key, map: b.map, seed: b.seed, diff: difficulty,
    base: slotHash(b.base), add, rec: boardDirty(b) ? packRec(captureBoard()) : null });
  try { localStorage.setItem(journalKey(b), text); return localStorage.getItem(journalKey(b)) === text; } catch (e) { return false; }
}
function dropJournal(b){ try { localStorage.removeItem(journalKey(b)); } catch (e) {} }
// run `fn` only if the page that called itself `tab` no longer exists
async function whenTabGone(tab, at, fn){
  if (tab === TAB_ID) return;
  if (!locksOK) { if (tab === PREV_TAB_ID || Date.now() - at > 15000) await fn(); return; }
  const name = 'proverbs2:tab-' + tab;
  // a page that is being reloaded lets go of its lock a moment after we start
  const opts = Date.now() - at < 15000 ? { signal: AbortSignal.timeout(1500) } : { ifAvailable: true };
  try { await navigator.locks.request(name, opts, lock => lock ? fn() : undefined); }
  catch (e) { if (!e || (e.name !== 'TimeoutError' && e.name !== 'AbortError')) throw e; }
}
// Fold in edits left by pages that closed before they could take the lock: all of
// them, or only those for one slot. Same rule as any other save.
let recovered = null;          // what to say about it, once a board is up to say it on
function tellRecovered(){
  if (recovered && !document.getElementById('coopNotes').textContent.includes(recovered)) coopNote(recovered, null, null);
  recovered = null;
}
async function recoverPending(onlyKey){
  let kept = 0, folded = 0, stuck = 0;
  for (const jk of lsKeys(JOURNAL_PREFIX)) {
    let j = null;
    try { j = JSON.parse(lsGet(jk)); } catch (e) {}
    if (!j || !j.key || (onlyKey && j.key !== onlyKey)) continue;
    try {
      await whenTabGone(j.tab, j.at, () => withLock(j.key, () => {
        // as it is now: the page may have written more while we waited for it to go
        try { j = JSON.parse(lsGet(jk)); } catch (e) { return; }
        if (!j || !j.key) return;                             // another page got here first
        const rec = unpackRec(j.rec);
        if (j.rec && (!rec || rec.state === null)) return;
        const cur = readSlot(j.key);
        if (!rec || sameSlot(cur, rec)) {                     // only play time is missing
          if (cur.state !== null && saveMs(j.add)) {
            const time = String(saveMs(cur.time) + saveMs(j.add));
            localStorage.setItem(j.key + '-time', time);      // throws if refused: still in the journal
            if (lsGet(j.key + '-time') !== time) return;      // a little play time; not worth a warning
          }
        } else {
          if (slotHash(cur) === j.base) {
            rec.time = String(saveMs(cur.time) + saveMs(j.add));
            if (!putSlot(j.key, rec).ok) { stuck++; return; } // still in the journal; try again next time
            folded++;
          } else {
            if (!keepCopy(j.map, j.seed, rec, 'Edits from a tab that closed').ok) { stuck++; return; }
            kept++;
          }
        }
        localStorage.removeItem(jk);
      }));
    } catch (e) {}
  }
  if (kept) recovered = 'Some edits from another tab clashed with a newer save. Both are safe: see Save or share → Earlier versions.';
  if (stuck) recovered = 'Your last edits before the page closed could not be put back: this browser’s storage is full. They are still there. Free some space under Save or share → Earlier versions, then reopen the canvas.';
  if (!switching) tellRecovered();
  if (folded && !onlyKey) syncFromStore();
  return folded + kept;
}
// Another tab stored newer progress on this canvas and we have nothing pending:
// show it, rather than letting this tab's stale copy become a conflict later.
function syncFromStore(){
  const b = BOARD;
  if (!editsOpen() || !boardOwned() || boardDirty(b) || online || solving) return;
  const slot = readSlot(b.key);
  if (sameSlot(slot, b.base)) return;
  if (slot.pic !== null && slot.pic !== Array.from(picTier.subarray(0, PICROSS.length)).join('')) {
    openBoard({ map: b.map, seed: b.seed, quick: true });   // patches are shaped differently now
    return;
  }
  replaySave();
  toast('This canvas was updated from your other tab.', true);
}
// put the stored progress back on the board that is already standing
function replaySave(){
  const running = timerStart >= 0, add = Math.max(0, timerTotal() - BOARD.time);
  wipeBoard();
  loadSave();
  timerBase += add;                // played here and not stored yet: the next save banks it
  settleBoard();
  if (running && !gameWon) timerStart = Date.now();
}
// tiles, digits or patches: any of them is progress another tab has made
let syncTimer = null;
addEventListener('storage', e => {
  if (!BOARD || [BOARD.key, BOARD.key + '-plots', BOARD.key + '-pic'].indexOf(e.key) < 0) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncFromStore, 250);
});

// Pause + bank the clock and get pending edits onto disk whenever the page may be
// about to go away. The journal is synchronous; the locked save follows if the
// page lives long enough, and clears the journal again.
// Hidden is often the last thing a page hears, so the journal is written there and then.
// The save proper follows in a moment, which a page that is closing never reaches.
function saveOnHide(){
  if (pageLeft) return;
  timerFold();
  if (BOARD) { writeJournal(BOARD); clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 300); }
}
let pageLeft = false;
addEventListener('visibilitychange', () => { if (document.hidden) saveOnHide(); else syncFromStore(); });
addEventListener('pagehide', () => {
  if (pageLeft) return;
  timerFold();
  if (BOARD && !writeJournal(BOARD)) return;   // no journal: all there is, is this page
  pageLeft = true;
  leaveLocks();
});
// brought back by the Back button: others may have stored this page's journal since
addEventListener('pageshow', e => { if (e.persisted && pageLeft) location.reload(); });
// Another tab left a journal for the canvas on screen. If that tab only went into the
// background it stores the edits itself; if it closed, they are folded in here.
function watchJournal(jk, tries){
  setTimeout(async () => {
    const b = BOARD;
    if (lsGet(jk) === null || !b || b.owner !== 'solo' || !jk.endsWith('|' + b.key)) return;
    if (editsOpen() && !boardDirty(b)) { await recoverPending(b.key); if (BOARD === b) syncFromStore(); }
    if (lsGet(jk) !== null && tries > 1) watchJournal(jk, tries - 1);
  }, 1000);
}
addEventListener('storage', e => { if (e.key && e.newValue && e.key.startsWith(JOURNAL_PREFIX) && BOARD && e.key.endsWith('|' + BOARD.key)) watchJournal(e.key, 15); });
addEventListener('beforeunload', e => {
  if (BOARD && boardDirty(BOARD) && !writeJournal(BOARD)) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- the play clock ----------
// total active play-time for the current map (banked + the live run)
function timerTotal(){ return timerBase + (timerStart < 0 ? 0 : Math.max(0, Date.now() - timerStart)); }
// fold the running delta into timerBase and stop the clock
function timerFold(){ if (timerStart >= 0) { timerBase = timerTotal(); timerStart = -1; } }
function timerPause(){ timerFold(); return flushSave(); }
// the first genuine edit of a run starts the clock; a match keeps its own
function timerTouch(){ if (timerStart < 0 && !solving && !PVP.active && !gameWon) timerStart = Date.now(); }

// ---------- when a save does not go through ----------
const SAVE_TROUBLE = {
  conflict: 'Another tab has saved different progress on this canvas. Nothing has been overwritten: choose which version to carry on with. The other one is kept under Save or share → Earlier versions.',
  write: 'Your browser refused to store your latest stitches, usually because its storage is full or blocked. The last save is untouched and your stitches are still on screen. Save them to a file to be safe, then try again.',
  busy: 'Another tab is holding the save for this canvas. Your stitches are still on screen. Close other tabs of the game, then try again.',
};
let saveRetry = null;   // what the player was doing when the save got in the way
function setSaveTrouble(b, r){
  b.trouble = r;
  const n = document.getElementById('saveNote');
  if (n) n.classList.add('show');
}
function clearSaveTrouble(b){
  if (b) b.trouble = null;
  const n = document.getElementById('saveNote');
  if (n && !(BOARD && BOARD.trouble)) n.classList.remove('show');
}
function askSaveTrouble(r, retry){
  saveRetry = retry || null;
  const why = (r && r.why) || (BOARD && BOARD.trouble && BOARD.trouble.why) || 'write';
  const el = id => document.getElementById(id);
  el('saveWhy').textContent = SAVE_TROUBLE[why] || SAVE_TROUBLE.write;
  el('btnSaveMine').style.display = el('btnSaveTheirs').style.display = why === 'conflict' ? '' : 'none';
  el('btnSaveRetry').style.display = why === 'conflict' ? 'none' : '';
  el('btnSaveLeave').style.display = why !== 'conflict' && retry ? '' : 'none';
  el('saveModal').classList.add('show');
}
function closeSaveTrouble(){ document.getElementById('saveModal').classList.remove('show'); }
async function retrySave(){
  const next = saveRetry;
  const r = await flushSave();
  if (!r.ok) { askSaveTrouble(r, next); toast('Still not saved.', true); return; }
  closeSaveTrouble(); saveRetry = null;
  toast('Saved.', true);
  if (next) next();
}
// settle a conflict. The version that is not chosen is copied aside first; if that
// copy cannot be stored, nothing changes.
async function resolveConflict(mine){
  const b = BOARD, next = saveRetry;
  if (!boardOwned()) return;
  // The board on screen is about to go: from the copy on it takes no more edits, a
  // guest's included, or they would be in neither version.
  const token = mine ? 0 : nextLoad(), live = () => mine || token === loadToken;
  if (!mine) switching = token;
  const r = await withLock(b.key, () => {
    if (BOARD !== b || !live()) return { ok: true };
    const cur = readSlot(b.key);
    const k = keepCopy(b.map, b.seed, mine ? cur : captureBoard(), mine ? 'Saved by another tab' : 'Edits from this tab');
    if (!k.ok) return k;
    if (mine) { b.base = cur; return commitBoard(b); }
    b.saved = b.edits;
    return { ok: true };
  }).catch(error => ({ ok: false, why: 'write', error }));
  if (!live()) return;             // the player went somewhere else meanwhile
  if (!r.ok && !mine) switching = 0;
  if (!r.ok) { toast('Could not keep a copy of the other version, so nothing was changed. Save this one to a file first.', true); return; }
  dropJournal(b); clearSaveTrouble(b); closeSaveTrouble(); saveRetry = null;
  // show the version that won before going on with whatever the conflict interrupted
  if (!mine && !(await openBoard({ map: b.map, seed: b.seed, flush: false, quick: true, reload: true }))) return;
  if (!mine && online && onlineRole === 'host') {      // the guests are still looking at the other version
    for (const k in peerStacks) delete peerStacks[k];
    for (const pid of peerIds()) sendSnapshot(pid);
  }
  if (next) next();
}
document.getElementById('saveNote').onclick = () => askSaveTrouble(BOARD && BOARD.trouble, null);
document.getElementById('btnSaveRetry').onclick = retrySave;
document.getElementById('btnSaveMine').onclick = () => resolveConflict(true);
document.getElementById('btnSaveTheirs').onclick = () => resolveConflict(false);
document.getElementById('btnSaveFile').onclick = () => downloadCode();
document.getElementById('btnSaveLeave').onclick = () => {
  const next = saveRetry; saveRetry = null;
  const b = BOARD;
  if (boardOwned()) {
    // The player has said to let these go, so the journal must not bring them back on
    // the next visit. If there is room, they can still be found under Earlier versions.
    dropJournal(b);
    const rec = captureBoard();
    if (boardDirty(b) && recHasMarks(rec)) keepCopy(b.map, b.seed, rec, 'Edits you left unsaved');
    b.saved = b.edits; b.time = timerTotal();
  }
  closeSaveTrouble(); clearSaveTrouble(BOARD);
  if (next) next();
};
document.getElementById('btnSaveClose').onclick = () => { saveRetry = null; closeSaveTrouble(); };

// ---------- clearing a canvas ----------
// blank the play state IN MEMORY ONLY. Nothing stored is touched.
function wipeBoard(){
  solveQueue.length = 0; solveAt = 0; solving = false;
  state.fill(0); wrong.clear(); cellOwner.fill(null); cellRev.fill(0);
  lastEditOwner = null;
  for (const z of ZONES) setZoneDigits(z, null);
  resetSelections();
  applyGivens();
  regionDone.fill(false); regionDoneAt.fill(0);
  gameWon = false; cancelWinDialog();
  mistakePromptOpen = false; mistakeFlagged.clear(); clearPaneCards(); clearCoopNotes();
  quoteQueue.length = 0; document.getElementById('charModal').classList.remove('show');
  timerBase = 0; timerStart = -1; timerShown = '';
  clearUndo();
  boardGen++; needsDraw = true;
}
// Start this canvas over. The progress being cleared is copied to Earlier versions
// first; without that copy nothing is cleared.
async function resetGame(){
  if (!editsOpen()) return false;
  if (PVP.active) { toast('Leave the match before clearing this canvas.', true); return false; }
  if (online || !boardOwned()) { toast('This board is shared. Leave the session before clearing your own canvas.', true); return false; }
  const b = BOARD;
  const r = await withLock(b.key, () => {
    if (BOARD !== b || !editsOpen() || net || online || PVP.active) return { ok: false, why: 'busy' };   // no longer theirs alone to clear
    const cur = readSlot(b.key), live = captureBoard();
    for (const rec of sameSlot(cur, live) ? [live] : [cur, live]) {
      if (!recHasMarks(rec)) continue;
      const k = keepCopy(b.map, b.seed, rec, 'Before a reset');
      if (!k.ok) return k;
    }
    try { for (const [, sfx] of SLOT_FIELDS) localStorage.removeItem(b.key + sfx); }
    catch (error) { return { ok: false, why: 'write', error }; }
    b.base = readSlot(b.key); b.edits = b.saved = 0; b.time = 0;
    clearTimeout(saveTimer);
    dropJournal(b); clearSaveTrouble(b);
    wipeBoard();
    return { ok: true };
  }).catch(error => ({ ok: false, why: 'write', error }));
  if (!r.ok && r.why === 'busy') { toast('Nothing was cleared: the canvas was busy. Try again in a moment.', true); return false; }
  if (!r.ok) { toast('Nothing was cleared: a safety copy of this canvas could not be stored. Free some space under Save or share → Earlier versions.', true); return false; }
  setQuotesShown([]);
  updateHUD(); fitView(); needsDraw = true;
  return true;
}

// ---------- earlier versions, as the player sees them ----------
// other weaves of this canvas that hold progress but are not the one in play
function otherWeaves(map){
  const up = BOARD && BOARD.map === map ? BOARD.seed : seedFor(map);
  const re = new RegExp('^proverbs2-' + map.replace(/[^\w-]/g, '\\$&') + '(?:-s(\\d+))?-v3$'), out = [];
  for (const k of lsKeys('proverbs2-' + map)) {
    const m = re.exec(k);
    if (!m) continue;
    const seed = m[1] === undefined ? mapDef(map).seed : +m[1];
    if (!validSeed(seed) || seed === up) continue;
    const slot = readSlot(k);
    if (recHasMarks(slot)) out.push({ seed, slot });
  }
  return out;
}
function renderKept(){
  const host = document.getElementById('keptList');
  if (!host) return;
  host.innerHTML = '';
  const own = boardOwned() && !online;
  const row = (title, sub, btns) => {
    const el = document.createElement('div'); el.className = 'keptRow';
    const t = document.createElement('div'); t.className = 'keptText';
    const b = document.createElement('b'); b.textContent = title;
    const s = document.createElement('span'); s.textContent = sub;
    t.append(b, s); el.append(t);
    for (const [label, fn] of btns) { const x = document.createElement('button'); x.textContent = label; x.onclick = () => fn(x); el.append(x); }
    host.append(el);
  };
  const sum = r => (saveMs(r.pct) || 0) + '% · ' + fmtTime(saveMs(r.time));
  if (own) for (const w of otherWeaves(currentMap))
    row(w.seed === mapDef().seed ? 'The original weave' : 'Weave ' + w.seed, sum(w.slot),
      [['Open', () => { document.getElementById('shareModal').classList.remove('show'); reweaveCanvas(w.seed); }]]);
  for (const k of listKept(currentMap)) {
    const rec = unpackRec(k.rec);
    if (!rec) continue;
    const btns = [];
    if (own && rec.state !== null && rec.state.length === N) btns.push(['Restore', () => restoreKept(k.key)]);
    btns.push(['Delete', x => {
      if (x.dataset.sure) { try { localStorage.removeItem(k.key); } catch (e) {} renderKept(); }
      else { x.dataset.sure = '1'; x.textContent = 'Delete for good?'; }
    }]);
    row(new Date(k.at).toLocaleString(), k.why + ' · ' + sum(rec), btns);
  }
  document.getElementById('keptWrap').style.display = host.children.length ? '' : 'none';
}
// bring an earlier version back. What it replaces becomes an earlier version too.
async function restoreKept(keptKey){
  if (!editsOpen() || !boardOwned() || online || solving) return false;
  let k = null;
  try { k = JSON.parse(lsGet(keptKey)); } catch (e) {}
  const rec = k && unpackRec(k.rec);
  if (!rec || k.map !== currentMap || rec.state === null || rec.state.length !== N) { toast('That copy could not be read.', true); return false; }
  // from here the board takes no more edits: they would be on the version that goes
  const token = nextLoad(), live = () => token === loadToken, free = () => { if (live()) switching = 0; };
  switching = token;
  const f = await flushSave();
  if (!live()) return false;
  if (!f.ok) { free(); askSaveTrouble(f, () => restoreKept(keptKey)); return false; }
  const key = saveKeyFor(k.map, k.seed);
  const r = await withLock(key, () => {
    if (!live()) return { ok: false, why: 'busy' };      // the player went somewhere else meanwhile
    const cur = readSlot(key);
    if (recHasMarks(cur)) { const c = keepCopy(k.map, k.seed, cur, 'Before restoring a copy'); if (!c.ok) return c; }
    const next = {
      state: rec.state, zones: rec.zones === null ? '[]' : rec.zones,
      pic: rec.pic === null ? Array.from(picTier.subarray(0, PICROSS.length)).join('') : rec.pic,
      time: String(Math.max(saveMs(rec.time), saveMs(cur.time))), pct: rec.pct === null ? '0' : rec.pct, done: rec.done === null ? '' : rec.done,
    };
    return putSlot(key, next);
  }).catch(error => ({ ok: false, why: 'write', error }));
  if (!r.ok) { free(); toast('Could not restore that copy. Your current progress is unchanged.', true); return false; }
  if (!live()) return false;
  document.getElementById('shareModal').classList.remove('show');
  const ok = await openBoard({ map: k.map, seed: k.seed, flush: false, quick: true });
  if (ok) recordSeed(k.map, k.seed);
  if (ok) toast('Earlier version restored. What it replaced is still in the list.', true);
  return ok;
}
