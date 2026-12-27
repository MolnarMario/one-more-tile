// ============================================================
//  BOARDS — opening, switching, sharing and lending a canvas
// ============================================================
// openBoard() is the only way a board gets replaced: first launch, map switch,
// reweave, import, a friend's board, a match, and coming home from either. In
// order, it
//   1. freezes edits and gets the pending ones stored (verified), or stops,
//   2. fetches the picture, or stops,
//   3. only then drops the old board and builds the new one,
//   4. replays saved, imported or shared marks and hands the board over.
// Up to step 3 nothing has changed, so a failure leaves the old board playable.
// Every asynchronous step checks that no newer load has started since.
//
// HOME is the last canvas of the player's own that was up. A friend's board or a
// match goes up only once it has been stored, nothing writes to it meanwhile, and
// goHome() brings it back.
let HOME = null;               // { map, seed, diff }, or null before the first one
let dropLoad = null;
// start a new load and call off whichever one is running
function nextLoad(){
  cancelGeneration();
  if (dropLoad) { dropLoad(); dropLoad = null; }
  return ++loadToken;
}
// is the board on screen a finished one of the player's own (stored or not)?
function boardHome(){ return !!BOARD && !BOARD.building && (BOARD.owner === 'solo' || BOARD.owner === 'none'); }
// the tier to open things at when no board of the player's own says otherwise (never
// the one in play now: that may be a host's)
function prefDiff(){ const d = lsGet(DIFF_KEY); return DIFF[d] ? d : 'medium'; }
function hideLoader(){
  GEN.active = false; document.body.classList.remove('generating');
  document.getElementById('loader').classList.add('done');
}
function storePref(key, v){ try { localStorage.setItem(key, v); } catch (e) {} }

let mapImgCache = {};
// a map's decoded picture, or null if it could not be loaded
function mapImage(id){
  const c = mapImgCache[id];
  if (c && c.complete && c.naturalWidth) return Promise.resolve(c);
  return new Promise(res => {
    const im = new Image();
    im.onload = () => { mapImgCache[id] = im; res(im); };
    im.onerror = () => { delete mapImgCache[id]; res(null); };
    im.src = mapDef(id).src;
  });
}

// which tier each picross patch is shaped at for this load: the sender's for a
// shared board, else this canvas's own save. Needs the target map's PICROSS.
function wantedPics(o, seed, diff){
  const want = new Array(PICROSS.length).fill(Math.max(0, DIFF_ORDER.indexOf(diff)));
  const from = o.data ? o.data.pics : null;
  if (from) { for (let k = 0; k < want.length && k < from.length; k++) want[k] = from[k]; return want; }
  if (o.data) return want;
  const slot = readSlot(saveKeyFor(o.map, seed));
  if (!slot.pic || slot.pic.length !== want.length || !slot.state || slot.state.length !== N) return want;
  for (let k = 0; k < want.length; k++) {
    const v = slot.pic.charCodeAt(k) - 48;
    if (!(v >= 0 && v < DIFF_ORDER.length)) continue;
    // a patch keeps the shape it was stitched against only while there is work in
    // it. Empty ones follow the difficulty we are loading at.
    for (const i of PICROSS[k].cells) if (slot.state[i] !== '0') { want[k] = v; break; }
  }
  return want;
}

// Put marks on the board that is standing and hand it to `owner`.
function placeBoard(o, owner){
  // a stroke begun on the board that goes must not run on over this one
  for (const pl of players) if (pl.drag && pl.drag.mode === 'paint') pl.drag = null;
  dropTouch();
  BOARD = newBoard(owner);
  if (owner === 'solo') HOME = { map: BOARD.map, seed: BOARD.seed, diff: difficulty };
  generated = true;
  wipeBoard();
  if (o.data) {
    if (owner === 'solo') {
      BOARD.base = o.expect || readSlot(BOARD.key);
      BOARD.time = timerBase = saveMs(BOARD.base.time);
    }
    applyPayload(o.data, o.owners || (owner === 'solo' ? 'me' : 'import'));
  } else loadSave();
  settleBoard();
}
// everything derived from the marks, without firing a single toast or quote
function settleBoard(){
  applyGivens();
  for (let r = 0; r < REG_PIX; r++) checkRegion(r, true);
  for (const p of PICROSS) checkRegion(p.region, true);
  for (const z of ZONES) checkZone(z, true);
  gameWon = regionDone.length > 0 && regionDone.every(Boolean);
  loadQuotes();
  updateHUD(); updateUndoBtn();
  persistMenuSummary();
  boardGen++; needsDraw = true;
}

// o: { map, seed, diff, owner, data, owners, expect, flush, quick, retry, reload }
// reload: take the marks from storage even if storage holds what this board started from
// Resolves true once the board is up and playable, false if it was not opened (the
// reason has been shown) or a newer load took over.
async function openBoard(o){
  if (solving) { solveQueue.length = 0; solveAt = 0; solving = false; scheduleSave(); }
  const token = nextLoad(), live = () => token === loadToken;
  if (BOARD && BOARD.building) { BOARD = null; generated = false; }   // half rewoven, and stored before that began
  const owner = o.owner || 'solo', diff = o.diff || difficulty;
  // give up on this one: the board that was up is still there, or else the player's
  // last own canvas is reopened from storage, or else the menu
  const stop = async msg => {
    if (!live()) return false;
    switching = 0;
    if (msg) toast(msg, true);
    if (BOARD) return false;
    hideLoader();
    if (HOME && !o.recovering) await openBoard({ map: HOME.map, seed: HOME.seed, diff: HOME.diff, flush: false, quick: true, recovering: true });
    else showMenu();
    return false;
  };
  switching = token;
  timerFold();
  if (mapLockedOut(o.map)) {
    const open = await unlockMap(o.map);
    if (!live()) return false;
    if (!open) return stop();
  }
  const seed = o.seed === undefined ? seedFor(o.map) : o.seed, stock = !isCustomSeed(o.map, seed);
  if (stock) BAKED.load(o.map);   // overlaps the save and the picture
  if (o.flush !== false) {
    const r = await flushSave();
    if (!live()) return false;
    if (!r.ok) { switching = 0; askSaveTrouble(r, o.retry || (() => openBoard(o))); return false; }
  }
  if (owner === 'solo') { await recoverPending(saveKeyFor(o.map, seed)); if (!live()) return false; }

  // the same puzzle is already standing: only the marks and the owner change
  if (BOARD && generated && BOARD.map === o.map && SEED === seed && difficulty === diff
      && wantedPics(o, seed, diff).every((v, k) => v === picTier[k])) {
    const same = owner === 'solo' && BOARD.owner === 'solo' && !o.data && !o.reload && sameSlot(readSlot(BOARD.key), BOARD.base);
    if (!same) {
      // a plot that was solved before a tier switch still has its old givens
      if (ZONES.some(z => z.tier !== difficulty)) { regionDone.fill(false); regenZones(); }
      placeBoard(o, owner);
    }
    tellRecovered();
    switching = 0;
    hideMenu();
    return true;
  }

  const slow = setTimeout(() => { if (live()) toast('Fetching ' + mapDef(o.map).name + '…', true); }, 500);
  const image = await mapImage(o.map);
  if (stock) await BAKED.ready(o.map);
  clearTimeout(slow);
  if (!live()) return false;
  if (!image) return stop('Could not load that picture, so nothing was changed. Try again.');

  // ---- point of no return: the old board is stored, and goes ----
  BOARD = null; generated = false;
  clearTimeout(saveTimer);
  cancelWinDialog();
  hideMenu();
  document.getElementById('shareModal').classList.remove('show');
  try {
    currentMap = o.map; SEED = seed; difficulty = diff;
    if (owner === 'solo') storePref(MAP_KEY, o.map);
    updateMapSel(); updateDiffSel();
    dimsForImage(image, mapDef());
    regionDone = []; regionDoneAt = [];
    sampleImage(image);      // paint + edge map (region borders flood along the edges)
    buildLayout();
    forgetSquares();
    const want = wantedPics(o, seed, diff);
    picTier.fill(Math.max(0, DIFF_ORDER.indexOf(diff)));
    want.forEach((v, k) => { picTier[k] = v; });
    const hit = await boardCacheProbe();
    if (!live()) return false;
    const shown = new Promise(res => { dropLoad = res; beginGen('load', res, hit, o.quick); });
    if (!(await prepareSolution(live))) return false;
    regenClues(genClueReady);
    await shown;
    if (!live()) return false;
    dropLoad = null;
    // another tab may have saved work on a patch of another shape while this one was built
    if (wantedPics(o, seed, diff).some((v, k) => v !== picTier[k])) return openBoard(Object.assign({}, o, { flush: false, quick: true }));
    placeBoard(o, owner);
    tellRecovered();
    switching = 0;
  } catch (e) {
    console.error('[board]', e);
    BOARD = live() ? null : BOARD;
    return stop('Something went wrong building that canvas. Your saved progress is untouched.');
  }
  for (const pl of players) fitView(pl);
  document.getElementById('loader').classList.add('done');
  setTimeout(maybeShowAdvanced, 600);
  startMusicOnce();
  return true;
}
// fallback, in case the menu's idle callback never got to it (initBgm no-ops if it did)
let musicAsked = false;
function startMusicOnce(){
  if (musicAsked) return;
  musicAsked = true;
  setTimeout(() => {
    if (!bgmWanted) return;   // don't fetch the (large) track for someone who turned music off
    if (window.requestIdleCallback) requestIdleCallback(initBgm, { timeout: 5000 }); else initBgm();
  }, 1200);
}
// Back to the player's own canvas after a friend's board or a match. If one is up
// already it stays; if there has never been one, that means the menu.
async function goHome(){
  if (boardHome()) { if (switching) { nextLoad(); switching = 0; } return true; }
  if (HOME) {
    const ok = await openBoard({ map: HOME.map, seed: HOME.seed, diff: HOME.diff, flush: false, quick: true });
    if (!ok && !switching && !boardHome()) showMenu();
    return ok;
  }
  nextLoad(); switching = 0;
  BOARD = null; generated = false;
  hideLoader();
  difficulty = prefDiff(); updateDiffSel();
  showMenu();
  return true;
}
// may the player change the whole board (tier, weave, reset, import) right now?
function boardIsMine(what){
  if (!editsOpen() || solving) { toast('One moment, the canvas is still busy.', true); return false; }
  if (PVP.active) { toast('Leave the match before ' + what + '.', true); return false; }
  if (BOARD.owner === 'none') { toast('The save for this canvas could not be read, so it has been left alone. Free some storage and reopen the canvas before ' + what + '.', true); return false; }
  if (online || net || !boardOwned()) { toast('Everyone in the session shares this board. Leave it before ' + what + '.', true); return false; }
  return true;
}

// Reweave the current canvas at `seed` (null = back to the canonical weave). The
// painting, regions and plots stay; sol[] and the clues change. Each weave has its
// own save, so you can walk back and forth between them.
async function reweaveCanvas(seed){
  if (!boardIsMine('reweaving')) return false;
  const map = currentMap, s = seed === null ? mapDef().seed : seed >>> 0;
  const ok = await openBoard({ map, seed: s, retry: () => reweaveCanvas(seed) });
  if (ok) await recordSeed(map, s);
  return ok;
}

// Change tier on the board that is up. Only the clues are rewoven: sol[] outside
// untouched picross patches never changes, so every stitch survives.
async function setDifficulty(d){
  if (!DIFF[d] || d === difficulty || !boardIsMine('changing the difficulty')) return false;
  const token = nextLoad(), live = () => token === loadToken, b = BOARD;
  switching = token;
  timerFold();
  const r = await flushSave();
  if (!live()) return false;
  if (!r.ok) { switching = 0; askSaveTrouble(r, () => setDifficulty(d)); return false; }
  b.building = true;      // from here a newer load has to rebuild rather than reuse this one
  difficulty = d; updateDiffSel();
  const hit = await boardCacheProbe();
  if (!live()) return false;
  const shown = new Promise(res => { dropLoad = res; beginGen('diff', res, hit); });
  setTimeout(() => { if (live()) regenClues(genClueReady, true); }, 80);
  await shown;
  if (!live()) return false;
  dropLoad = null; switching = 0; b.building = false;
  HOME.diff = d;
  storePref(DIFF_KEY, d);
  applyGivens();
  clearUndo();                                   // clues changed; old snapshots no longer apply
  for (const z of ZONES) checkZone(z);           // a kinder tier can print the last missing digit
  if (b.base && b.base.state !== null) scheduleSave();
  updateHUD();
  boardGen++; needsDraw = true;
  toast('Difficulty: ' + DIFF[d].label + '. The clues have been rewoven. Your stitches are safe.', true);
  setTimeout(maybeShowAdvanced, 520);
  return true;
}

// ============================================================
//  SHARE / EXPORT-IMPORT
//  Every copy of the game builds the identical board from map + weave + tier, so a
//  code only carries that identity plus the marks. Boards differ in size per map,
//  so it is self-describing. Binary layout (then base64, prefixed with SHARE_TAG):
//    [0]      version (v7 current; v3..v6 still decode)
//    [1]      difficulty index into DIFF_ORDER (0..4)
//    v5+: [2] map-id length L, then the map id (ASCII) — a STABLE identity, unlike
//         an array index
//    v7+: 4 bytes of SEED (big-endian): which weave. Older codes mean the canonical one
//    then GW(2, big-endian), GH(2), zones(1)
//    v3/v4: [2] map index into LEGACY_MAP_IDS; v4 dims 2 bytes [3-6] + [7]=zones,
//         v3 dims 1 byte [3]/[4] + [5]=zones
//    then per zone: [n][ceil(n*n/2) bytes of digits, 4 bits each]
//    v6+: [count] then that many picross tier bytes (index into DIFF_ORDER). Patch
//         content is tier-shaped (see shapePicross) and the recipient rebuilds the
//         board, so it must rebuild the sender's exact patches. Older codes mean
//         "every patch at the code's difficulty".
//    then state: GW*GH cells, 2 bits each, 4 per byte → ceil(N/4) bytes
// ============================================================
const SHARE_TAG = 'NPXS3:';
const SHARE_VER = 7;
// FROZEN persistence table: v3/v4 codes stored the map as an index into MAPS as it
// was ordered at v4. DO NOT edit or reorder this when maps are added or reordered.
const LEGACY_MAP_IDS = ['angels', 'amigos', 'blinding-lights', 'zenitsu', 'castle', 'crew', 'fighters'];

// `blank` = the board's identity only, with no marks in it
function exportCode(blank){
  const idBytes = [];
  for (let k = 0; k < currentMap.length; k++) idBytes.push(currentMap.charCodeAt(k) & 255);
  let zBytes = 0;
  for (const z of ZONES) zBytes += 1 + ((z.n * z.n + 1) >> 1);
  const buf = new Uint8Array(3 + idBytes.length + 4 + 5 + zBytes + 1 + PICROSS.length + ((N + 3) >> 2));
  let o = 0;
  buf[o++] = SHARE_VER;
  buf[o++] = Math.max(0, DIFF_ORDER.indexOf(difficulty));
  buf[o++] = idBytes.length;
  for (const b of idBytes) buf[o++] = b;
  const sd = SEED >>> 0;
  buf[o++] = (sd >>> 24) & 255; buf[o++] = (sd >>> 16) & 255; buf[o++] = (sd >>> 8) & 255; buf[o++] = sd & 255;
  buf[o++] = (GW >> 8) & 255; buf[o++] = GW & 255;
  buf[o++] = (GH >> 8) & 255; buf[o++] = GH & 255;
  buf[o++] = ZONES.length;
  for (const z of ZONES) {
    const NN = z.n * z.n, e = blank || !z.entries ? new Uint8Array(NN) : z.entries;
    buf[o++] = z.n;
    for (let p = 0; p < NN; p += 2) buf[o++] = (e[p] & 15) | ((p + 1 < NN ? e[p + 1] & 15 : 0) << 4);
  }
  buf[o++] = PICROSS.length;
  for (let k = 0; k < PICROSS.length; k++) buf[o++] = picTier[k] & 255;
  if (!blank) for (let i = 0; i < N; i++) buf[o + (i >> 2)] |= (state[i] & 3) << ((i & 3) * 2);
  return SHARE_TAG + bytesToB64(buf);
}

// parse a code into { ver, diff, map, seed, gw, gh, state, zones, pics }, or null on
// any malformed / wrong-size input
function decodeCode(code){
  try {
    let s = (code || '').trim();
    if (!s) return null;
    if (s.startsWith(SHARE_TAG)) s = s.slice(SHARE_TAG.length);
    const buf = b64ToBytes(s.replace(/\s+/g, ''));
    if (!buf) return null;
    const ver = buf[0];
    if (buf.length < 6 || ver < 3 || ver > SHARE_VER) return null;
    const diff = DIFF_ORDER[buf[1]];
    if (!diff) return null;
    let map, gw, gh, nz, o, seed = null;
    if (ver >= 5) {
      const idLen = buf[2];
      if (idLen < 1 || idLen > 64 || buf.length < 3 + idLen + 5) return null;
      map = '';
      for (let k = 0; k < idLen; k++) map += String.fromCharCode(buf[3 + k]);
      if (!mapRow(map)) return null;                   // unknown / newer map id
      let h = 3 + idLen;
      if (ver >= 7) {
        if (buf.length < h + 4 + 5) return null;
        seed = ((buf[h] << 24) | (buf[h + 1] << 16) | (buf[h + 2] << 8) | buf[h + 3]) >>> 0;
        h += 4;
      }
      gw = (buf[h] << 8) | buf[h + 1]; gh = (buf[h + 2] << 8) | buf[h + 3]; nz = buf[h + 4]; o = h + 5;
    } else {
      map = LEGACY_MAP_IDS[buf[2]];
      if (!map || !mapRow(map)) return null;
      if (ver === 4) {
        if (buf.length < 8) return null;
        gw = (buf[3] << 8) | buf[4]; gh = (buf[5] << 8) | buf[6]; nz = buf[7]; o = 8;
      } else { gw = buf[3]; gh = buf[4]; nz = buf[5]; o = 6; }
    }
    if (gw < 1 || gh < 1 || gw * gh > MAXN) return null;
    const nn = gw * gh, zones = [];
    for (let k = 0; k < nz; k++) {
      if (o >= buf.length) return null;
      const n = buf[o++];
      if (n < 1 || n > 9) return null;
      const NN = n * n, need = (NN + 1) >> 1;
      if (o + need > buf.length) return null;
      const e = new Uint8Array(NN);
      for (let p = 0; p < NN; p++) e[p] = (buf[o + (p >> 1)] >> ((p & 1) * 4)) & 15;
      o += need;
      for (let p = 0; p < NN; p++) if (e[p] > n) return null;
      zones.push(e);
    }
    let pics = null;
    if (ver >= 6) {
      if (o >= buf.length) return null;
      const np = buf[o++];
      if (np > 32 || o + np > buf.length) return null;
      pics = Array.from(buf.subarray(o, o + np)); o += np;
      if (pics.some(v => v >= DIFF_ORDER.length)) return null;
    }
    if (buf.length !== o + ((nn + 3) >> 2)) return null;
    const st = new Uint8Array(nn);
    for (let i = 0; i < nn; i++) { st[i] = (buf[o + (i >> 2)] >> ((i & 3) * 2)) & 3; if (st[i] > 2) return null; }
    return { ver, diff, map, gw, gh, state: st, zones, pics, seed: seed === null ? mapDef(map).seed : seed };
  } catch (e) { return null; }
}
// Does a decoded code describe the board this build makes for that map? Checked
// before anything is touched. A private canvas has to be unlocked first. v3/v4 codes
// may name fewer plots than the map has now; the ones they name must still match.
function payloadFits(d){
  const meta = MAP_META[d.map], plots = plotsFor(d.map);
  if (!meta || !plots || d.gw !== meta.gw || d.gh !== meta.gh) return false;
  if (d.ver >= 5 ? d.zones.length !== plots.zones.length : d.zones.length > plots.zones.length) return false;
  if (d.zones.some((e, k) => e.length !== plots.zones[k].n * plots.zones[k].n)) return false;
  return !d.pics || d.pics.length === plots.picross.length;
}
function blankPayload(d){ d.state.fill(0); d.zones = d.zones.map(e => new Uint8Array(e.length)); return d; }

// lay a decoded payload's marks onto the wiped board. `owners` is who they belong
// to: one name for all of them, or { cell(i), digit(k, p) }.
function applyPayload(d, owners){
  const of = typeof owners === 'string' ? { cell: () => owners, digit: () => owners } : owners;
  for (let i = 0; i < N; i++) {
    if (zoneOf[i] >= 0 || !d.state[i]) continue;
    state[i] = d.state[i];
    cellOwner[i] = of.cell(i);
    if ((state[i] === 1) !== (sol[i] === 1)) wrong.add(i);
  }
  ZONES.forEach((z, k) => setZoneDigits(z, d.zones[k], p => of.digit(k, p)));
}

// Load a code or file the player pasted. The progress it lands on is copied to
// Earlier versions first and stays there. Resolves { ok } or { ok:false, why };
// every failure has already been explained to the player.
async function importCode(code){
  const no = (why, msg) => { if (msg) toast(msg, true); return { ok: false, why }; };
  if (!boardIsMine('importing')) return no('busy');
  const from = BOARD;
  const d = decodeCode(code);
  if (!d) return no('unreadable', 'Hmm, I could not read that code. Check you copied all of it.');
  if (mapLockedOut(d.map) && !(await unlockMap(d.map))) return no('locked', 'That canvas is private. It needs its access code to open.');
  if (!payloadFits(d)) return no('mismatch', 'That code is for a different version of this canvas, so nothing was imported.');
  const f = await flushSave();
  if (!f.ok) { askSaveTrouble(f, () => importCode(code)); return no(f.why); }
  const key = saveKeyFor(d.map, d.seed);
  await recoverPending(key);
  let expect = null;
  const k = await withLock(key, () => {
    expect = readSlot(key);
    return recHasMarks(expect) ? keepCopy(d.map, d.seed, expect, 'Before an import') : { ok: true };
  }).catch(() => ({ ok: false, why: 'write' }));
  if (!k.ok) return no('write', 'Nothing was imported: a safety copy of your own progress could not be stored. Free some space under Save or share → Earlier versions.');
  // the waits above can be long: the player may have opened another canvas or a session since
  if (BOARD !== from || !editsOpen() || net || online || PVP.active) return no('busy', 'Nothing was imported, because you had moved on from that canvas. Import the code again if you still want it.');
  if (!(await openBoard({ map: d.map, seed: d.seed, diff: d.diff, data: d, expect }))) return no('load');
  const b = BOARD, adopt = () => { storePref(DIFF_KEY, difficulty); return recordSeed(d.map, d.seed); };
  scheduleSave();
  const s = await flushSave();
  if (!s.ok) {
    if (BOARD === b) b.onStored = adopt;   // the map opens on this weave once its marks are stored
    askSaveTrouble(s, null);
    return no(s.why);
  }
  await adopt();
  toast('Canvas imported and saved. Your earlier progress is under Save or share → Earlier versions.', true);
  return { ok: true };
}
// hand the live board to the browser as a file: works even when storage does not
function downloadCode(){
  const url = URL.createObjectURL(new Blob([exportCode()], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = 'one-more-tile-' + currentMap + '.npxs';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('Saved ' + a.download + '. Load it again from Save or share.', true);
}
