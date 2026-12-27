// ============================================================
//  ONLINE CO-OP — browsers sharing ONE board over a swappable transport
// ============================================================
// Everyone builds the same board from map + weave + tier, so only edits cross the
// wire. The HOST decides their order. A guest sends what it wants to do ('edit')
// and shows it as a preview; the host applies it (or refuses), numbers it, and
// tells everyone ('apply', with a revision one higher than the last). Guests change
// their board only from those confirmed messages, in that order, so two people
// stitching the same tile always end up with the same tile, the same author and
// the same finished regions. A guest that misses a number asks for a snapshot.
//
// The guest's board is on loan (BOARD.owner 'guest'): nothing on this page can
// store it as the player's own except keepSharedBoard(), which they choose.
const PROTO_V = 1;
let net = null;             // active transport, or null
let online = false;         // in a session (host: hosting; guest: on the host's board)
let onlineRole = null;      // 'host' | 'join'
let myPeerId = 'me';
let netSeq = 0;
let coopPeers = {};         // pid -> { cell, view, seq, op, asked } — every OTHER participant
let hostPid = null;         // (guest side) the host's id — only its leaving ends the session
let watchPartner = false;   // split-screen mirror of everyone's viewports
let maxGuests = 1;          // host's chosen guest cap (1..3 → 2..4 players total)
let lastPresenceAt = 0, lastPresenceKey = '';
let coRev = 0;              // host: last revision handed out · guest: last one applied
let coWaiting = [];         // guest: confirmed edits that arrived while the board was building
let coAsked = 0;            // guest: when we last asked for a snapshot
let coMissed = false;       // guest: edits came in while we were loading that there was no room for
let coBehind = false;       // guest: we missed something, and the board that makes up for it is not here yet
let coRetry = null;         // guest: timer that asks again
let coOp = 0;               // guest: number of the last thing we asked the host to do
let coStroke = 0;           // guest: groups the tiles of one drag into one undo step
const coPend = new Map();   // guest preview: cell index or 'z:p' -> { op, v }
const peerStacks = {};      // host: pid -> that guest's undo history

function peerIds(){ return Object.keys(coopPeers); }
function peerCount(){ return peerIds().length; }
// a stable, human name for a peer. There are no player names, so we number peers
// "Player 2, 3, …" in order of first sighting (this machine's P1 is myself).
let nextPeerNum = 2;
let peerNums = {};   // pid -> display number. Kept OUT of coopPeers, which is the roster:
                     // naming a peer must never be what puts it on the roster.
function peerLabel(pid){
  if (!pid || pid === 'peer' || pid === 'me' || pid === 'import') return 'A teammate';
  if (!peerNums[pid]) peerNums[pid] = nextPeerNum++;
  return 'Player ' + peerNums[pid];
}
// synthetic, read-only "player" mirroring a remote participant's viewport (watch grid)
function peerPlayerFor(id, idx){
  const pp = coopPeers[id] || {};
  return { id: idx, view: pp.view || players[0].view, cursor: (pp.cell != null) ? pp.cell : -1,
           hoverCell: -1, lastInput: 'pad', padActive: true, selZ: -1, selP: -1, _remote: true };
}

function netEnvelope(type, data){ return { v: PROTO_V, app: APP_VERSION, compat: BOARD_COMPAT, pid: myPeerId, seq: netSeq++, type, data }; }
// WHO REALLY SENT THIS. `msg.pid` is written by the sender and is therefore worth
// nothing for authorisation — it survives only as a display hint. The transport
// hands us the connection a frame arrived on, and that is the identity we use:
//   host  — talks to every guest directly, so the connection IS the sender.
//   guest — hears everything over its one connection to the host, so the
//           connection alone cannot tell a host frame from a relayed guest frame.
//           The host stamps `src` on everything it relays (see PeerNet.wire), so
//           a stamped frame is by definition NOT the host's own.
// LoopbackNet is a broadcast bus with no relay, so `from` is already the true
// sender there and no frame ever carries `src`.
function netOrigin(msg, from){
  if (onlineRole === 'host') return from;
  return (msg && msg.src) || from;
}
const NET_MAX_CODE = 262144;     // a whole board is the only large thing on the wire
const NET_MAX_PENDING = 4096;    // confirmed edits held while a joiner builds the board
const NET_MAX_PEERS = 8;         // roster ceiling, so a peer list cannot grow without bound
const NET_MAX_CELLS = 512;       // edits in one 'edit' message
function netCodeOK(s){ return typeof s === 'string' && s.length > 0 && s.length <= NET_MAX_CODE; }
function netSend(type, data){ if (net) net.send(netEnvelope(type, data)); }
function netSendTo(pid, type, data){ if (net) net.sendTo(pid, netEnvelope(type, data)); }

// ---------- the shared board ----------
function guestLive(){ return online && onlineRole === 'join' && !!BOARD && BOARD.owner === 'guest'; }
function hostLive(){ return online && onlineRole === 'host' && !PVP.active; }
// what this player sees on a tile: their own unconfirmed edit, else the real mark
function shownCell(i){ const p = coPend.get(i); return p ? p.v : state[i]; }
function shownDigit(zone, p){ const q = coPend.get(zone.idx + ':' + p); return q ? q.v : zone.entries[p]; }
// guest: ask the host for an edit and preview it
function askEdit(cells, digits){
  const op = ++coOp;
  for (const [i, s] of cells) coPend.set(i, { op, v: s });
  for (const [z, p, v] of digits) coPend.set(z + ':' + p, { op, v });
  netSendTo(hostPid, 'edit', { op, k: coStroke, c: cells, d: digits });
  boardGen++; needsDraw = true;
}
function askAction(act){ netSendTo(hostPid, 'edit', { op: ++coOp, act }); }
function settlePreview(op, upTo){
  for (const [k, p] of coPend) if (upTo ? p.op <= op : p.op === op) coPend.delete(k);
  boardGen++; needsDraw = true;
}
// host: tell every guest about an edit that has just been applied here
function publishEdit(by, cells, digits, op){
  if (!hostLive() || (!cells.length && !digits.length)) return;
  netSend('apply', { rev: ++coRev, by, op, c: cells.map(e => [e[0], e[1], e[2] || null]), d: digits.map(e => [e[0], e[1], e[2], e[3] || null]) });
}
const isIdx = (v, n) => Number.isInteger(v) && v >= 0 && v < n;
// host: carry out what a guest asked for, or refuse it
function hostEdit(pid, m){
  const peer = coopPeers[pid];
  if (!peer || !m || !Number.isInteger(m.op) || m.op <= peer.op) return;
  peer.op = m.op;
  if (!editsOpen()) { netSendTo(pid, 'deny', { op: m.op }); return; }   // our board is being replaced
  const stack = peerStacks[pid] || (peerStacks[pid] = []);
  let done = null;
  if (m.act === 'undo') done = undoStroke(stack, pid);
  else if (m.act === 'clear') done = sweepErrors(i => cellOwner[i] === pid, pid, stack);
  else if (Array.isArray(m.c) && Array.isArray(m.d) && m.c.length + m.d.length <= NET_MAX_CELLS) {
    const cells = m.c.filter(e => Array.isArray(e) && isIdx(e[0], N) && isIdx(e[1], 3) && cellOpen(e[0])).map(e => [e[0], e[1], pid]);
    const digits = m.d.filter(e => Array.isArray(e) && isIdx(e[0], ZONES.length) && isIdx(e[1], ZONES[e[0]].n * ZONES[e[0]].n)
      && isIdx(e[2], ZONES[e[0]].n + 1) && digitOpen(ZONES[e[0]], e[1])).map(e => [e[0], e[1], e[2], pid]);
    if (cells.length || digits.length) {
      const top = stack[stack.length - 1];
      const log = top && top.k === m.k ? top : pushStroke(stack, m.k);
      done = commitEdits(cells, digits, pid, log);
    }
  }
  if (done) publishEdit(pid, done.cells, done.digits, m.op);
  else netSendTo(pid, 'deny', { op: m.op, act: typeof m.act === 'string' ? m.act.slice(0, 8) : undefined });
}
// names on the wire are the host's: 'me' is the host, and a guest is its peer id
function fromHost(tok){
  if (typeof tok !== 'string' || !tok || tok.length > 64) return null;
  return tok === 'me' ? hostPid : tok === myPeerId ? 'me' : tok;
}
// guest: apply one confirmed edit, if it is the next one
function applyConfirmed(m){
  if (!m || !Number.isInteger(m.rev) || m.rev <= coRev) return;
  if (m.rev !== coRev + 1 || !Array.isArray(m.c) || !Array.isArray(m.d)) { askSnapshot(); return; }
  const cells = m.c.filter(e => Array.isArray(e) && isIdx(e[0], N) && isIdx(e[1], 3) && zoneOf[e[0]] < 0).map(e => [e[0], e[1], fromHost(e[2])]);
  const digits = m.d.filter(e => Array.isArray(e) && isIdx(e[0], ZONES.length) && isIdx(e[1], ZONES[e[0]].n * ZONES[e[0]].n)
    && isIdx(e[2], ZONES[e[0]].n + 1) && ZONES[e[0]].puzzle[e[1]] === 0).map(e => [e[0], e[1], e[2], fromHost(e[3])]);
  // an edit inside a region we already finished means the two boards have drifted
  if (cells.some(e => regionDone[regionOf[e[0]]]) || digits.some(e => regionDone[ZONES[e[0]].region])) { askSnapshot(); return; }
  coRev = m.rev;
  const by = fromHost(m.by) || 'peer';
  if (by === 'me' && m.op) settlePreview(m.op);
  commitEdits(cells, digits, by, null);
}
// We are behind. Ask for the whole board, and go on asking until it comes: the
// request can be lost, or refused for following another too closely, and there may
// be no further edit to remind us.
function askSnapshot(){
  coBehind = true;
  clearTimeout(coRetry);
  coRetry = setTimeout(() => { if (coBehind && guestLive() && !switching) askSnapshot(); }, 1600);
  if (Date.now() - coAsked < 1500) return;
  coAsked = Date.now();
  netSendTo(hostPid, 'need-snapshot', { rev: coRev });
}
// who placed what, run-length coded over the MARKED tiles only
function packOwners(){
  const names = [], at = new Map(), id = o => { o = o || 'import'; if (!at.has(o)) { at.set(o, names.length); names.push(o); } return at.get(o); };
  const runs = [];
  for (let i = 0; i < N; i++) {
    if (zoneOf[i] >= 0 || !state[i]) continue;
    const v = id(cellOwner[i]);
    if (runs.length && runs[runs.length - 2] === v) runs[runs.length - 1]++; else runs.push(v, 1);
  }
  const digits = ZONES.map(z => Array.from(z.entries, (v, p) => v && z.puzzle[p] === 0 ? id(z.owner && z.owner[p]) : -1));
  return { names, runs, digits };
}
function unpackOwners(o, st){
  const names = o && Array.isArray(o.names) ? o.names.slice(0, 64).map(fromHost) : [];
  const cells = {};
  if (o && Array.isArray(o.runs)) {
    let k = 0, left = o.runs[1] | 0;
    for (let i = 0; i < st.length; i++) {
      if (!st[i]) continue;
      while (left <= 0 && k < o.runs.length) { k += 2; left = o.runs[k + 1] | 0; }
      if (k >= o.runs.length) break;
      cells[i] = names[o.runs[k]]; left--;
    }
  }
  return {
    cell: i => cells[i] || 'import',
    digit: (z, p) => (o && Array.isArray(o.digits) && Array.isArray(o.digits[z]) && names[o.digits[z][p]]) || 'import',
  };
}
function sendSnapshot(pid){
  netSendTo(pid, 'snapshot', { code: exportCode(), rev: coRev, owners: packOwners(), done: coopPeers[pid] ? coopPeers[pid].op : 0 });
}
// guest: put the host's board up. The player's own board is stored first (or the
// join stops there) and comes back when the session ends, however it ends.
async function takeSnapshot(d){
  const link = net, here = () => net === link && onlineRole === 'join';
  const quit = msg => { if (here()) { toast(msg, true); leaveOnline(); } };
  const data = decodeCode(d.code);
  if (!data) { quit('Could not read the host’s board.'); return; }
  if (mapLockedOut(data.map) && !(await unlockMap(data.map))) { quit('That canvas is private. It needs its access code to open.'); return; }
  if (!here()) return;
  if (!payloadFits(data)) { quit('The host’s canvas does not match yours. Refresh both games and try again.'); return; }
  online = online && guestLive();
  const ok = await openBoard({ map: data.map, seed: data.seed, diff: data.diff, data, owner: 'guest',
    owners: unpackOwners(d.owners, data.state), retry: () => { if (here()) takeSnapshot(d); } });
  if (!here()) return;
  if (!ok) {
    if (!document.getElementById('saveModal').classList.contains('show') && !switching) leaveOnline();
    return;
  }
  const fresh = !online;
  online = true; coRev = d.rev | 0; coAsked = 0; coBehind = false;
  settlePreview(d.done | 0, true);
  const held = coWaiting, missed = coMissed; coWaiting = []; coMissed = false;
  for (const m of held) applyConfirmed(m);
  if (missed) askSnapshot();
  setOnlineUI(); needsDraw = true;
  if (fresh) {
    document.getElementById('onlineJoinStatus').textContent = 'Joined. You are on the host’s board.';
    toast('Joined! You’re on the host’s board now. Your own canvas is saved and comes back when you leave.', true);
  }
}
// guest: keep a copy of the shared board as this player's own progress. Whatever it
// replaces goes to Earlier versions first, and "Saved" is only said once it is.
async function keepSharedBoard(){
  if (!guestLive() || !editsOpen()) { toast('One moment, the canvas is still busy.', true); return false; }
  if (coBehind) { toast('Your board is catching up with the host’s. Try again in a moment.', true); return false; }
  if (coPend.size) { toast('Your last tiles are still on their way to the host. Try again in a moment.', true); return false; }
  const b = BOARD, rec = captureBoard(), diff = difficulty;
  const r = await withLock(b.key, () => {
    const cur = readSlot(b.key);
    if (recHasMarks(cur)) { const k = keepCopy(b.map, b.seed, cur, 'Before keeping a co-op board'); if (!k.ok) return k; }
    rec.time = String(saveMs(cur.time));
    return putSlot(b.key, rec);
  }).catch(() => ({ ok: false }));
  if (!r.ok) { toast('Not saved: your browser refused to store it. Your own progress is unchanged. Use Save or share to keep a file instead.', true); return false; }
  await recordSeed(b.map, b.seed);
  if (HOME && BOARD === b && guestLive()) HOME = { map: b.map, seed: b.seed, diff };   // this is the board to come back to
  toast('Saved. This board is now your own progress for this map; what you had before is under Earlier versions.', true);
  return true;
}

// ---- protocol message router ----
// Every host→guest type checks origin === hostPid. Any new type must too.
function onNetMessage(msg, from){
  if (!msg || typeof msg !== 'object') return;
  const origin = netOrigin(msg, from), d = msg.data;     // authenticated; never msg.pid
  if (!origin) return;
  const asHost = onlineRole === 'host' && !!coopPeers[origin];
  const asGuest = onlineRole === 'join' && origin === hostPid;
  switch (msg.type) {
    case 'hello':       // host → joiner: compatibility handshake
      if (onlineRole !== 'join') break;
      if (msg.src) break;                         // relayed by the host ⇒ another guest sent it
      if (hostPid && hostPid !== origin) break;   // the host is decided once, at the first hello
      hostPid = origin;
      if (msg.compat !== BOARD_COMPAT) {
        netSendTo(origin, 'hello-ack', { ok: false, reason: 'version' });
        toast('Version mismatch: host is on v' + String(msg.app).slice(0, 16) + ', you are on v' + APP_VERSION + '. Update to play together.', true);
        leaveOnline();
      } else netSendTo(origin, 'hello-ack', { ok: true });   // then wait for the board
      break;
    case 'full':
      if (onlineRole === 'join' && (asGuest || (!hostPid && !msg.src))) { toast(d && d.started ? 'That match has already started.' : 'That game is full.', true); leaveOnline(); }
      break;
    case 'hello-ack':   // joiner → host: send that specific joiner the board
      if (!asHost || !d) break;
      if (!d.ok) { delete coopPeers[origin]; if (PVP.active) pvpLobbyRefresh(); toast('A player could not join: their game is a different version.', true); break; }
      if (PVP.active) { pvpInvite(origin); break; }
      sendSnapshot(origin);
      toast('A player is joining your board.', true);
      break;
    case 'need-snapshot':
      if (!asHost || PVP.active || Date.now() - (coopPeers[origin].asked || 0) < 1000) break;
      coopPeers[origin].asked = Date.now();
      sendSnapshot(origin);
      break;
    case 'snapshot':    // host → joiner: the board, its marks and who placed them
      if (!asGuest || PVP.active) break;
      if (d && netCodeOK(d.code)) takeSnapshot(d);
      break;
    case 'edit':        // guest → host: please do this
      if (asHost && hostLive()) hostEdit(origin, d);
      break;
    case 'deny':
      if (!asGuest || !d) break;
      settlePreview(d.op | 0);
      if (d.act === 'undo') toast('Nothing of yours to undo.', true);
      break;
    case 'apply':       // host → everyone: this happened, in this order
      if (!asGuest || PVP.active) break;
      if (guestLive() && !switching) applyConfirmed(d);
      else if (coWaiting.length < NET_MAX_PENDING) coWaiting.push(d);
      else coMissed = true;   // more than we hold: ask for the board again once ours is up
      break;
    case 'cursor':
      // The host only accepts presence from a peer it accepted; a guest's `origin`
      // is host-attested, so both sides are bounded by the host's real connections.
      if (!d || PVP.active || (!coopPeers[origin] && (onlineRole === 'host' || peerCount() >= NET_MAX_PEERS))) break;
      {
        const p = coopPeers[origin] || (coopPeers[origin] = { seq: -1, op: 0 }), v = d.view;
        if (msg.seq > p.seq) {
          p.seq = msg.seq;
          p.cell = isIdx(d.cell, N) ? d.cell : -1;
          p.view = v && isFinite(v.x) && isFinite(v.y) && v.s > 0 ? { x: +v.x, y: +v.y, s: Math.min(48, +v.s) } : null;
          needsDraw = true;
        }
      }
      break;
    case 'left':        // host → everyone: another guest is gone
      if (asGuest && d && typeof d.pid === 'string' && d.pid !== hostPid) handlePeerGone('', d.pid);
      break;
    case 'bye':
      handlePeerGone('A player left.', origin);
      break;
    default:
      if (typeof msg.type === 'string' && msg.type.startsWith('pvp-') && d) onPvpMessage(msg.type, d, origin, asHost, asGuest);
  }
}

// throttled local cursor + viewport broadcast (≈16 Hz, only when it changed)
function maybeSendPresence(now){
  if (!online || !net || PVP.active) return;   // a match never shows where anyone is working
  if (now - lastPresenceAt < 60) return;
  const pl = players[0], v = pl.view;
  const cell = (pl.lastInput === 'pad' && pl.padActive) ? pl.cursor : pl.hoverCell;
  const key = cell + '|' + Math.round(v.x) + '|' + Math.round(v.y) + '|' + v.s.toFixed(1);
  if (key === lastPresenceKey) return;
  lastPresenceKey = key; lastPresenceAt = now;
  netSend('cursor', { cell, view: { x: v.x, y: v.y, s: v.s } });
}

// ---- connection lifecycle ----
async function startNet(impl, role, roomId, onReady, onErr){
  if (net || online) await endSession();
  if (coop) exitCoop();
  if (role === 'host' && !PVP.active && !boardOwned()) { toast('Open a canvas first.', true); if (onErr) onErr(); return; }
  net = impl; onlineRole = role; coopPeers = {}; coRev = 0;
  const mine = () => net === impl;
  impl.on('peer', pid => {
    if (!mine() || role !== 'host' || coopPeers[pid]) return;   // a joiner just waits for the host's hello
    const started = PVP.active && PVP.phase !== 'lobby';
    if (started || peerCount() >= maxGuests) { netSendTo(pid, 'full', { started }); return; }
    coopPeers[pid] = { cell: -1, view: null, seq: -1, op: 0 };  // reserve the slot; fills in with presence
    netSendTo(pid, 'hello', { app: APP_VERSION });
    online = true; setOnlineUI(); needsDraw = true;
    if (PVP.active) pvpLobbyRefresh();   // someone new to wait for
  });
  impl.on('message', (m, from) => { if (mine()) onNetMessage(m, from); });
  impl.on('close', pid => { if (mine()) handlePeerGone('Connection closed.', pid); });
  impl.on('error', e => {
    if (!mine()) return;
    toast('Connection error: ' + ((e && e.message) || e), true);
    if (role !== 'join' || hostPid) return;
    dropNet(); setOnlineUI();        // never got as far as a host: a wrong code shows up here, not in the catch below
    if (onErr) onErr(e);
  });
  try {
    const info = (await impl.connect({ role, roomId })) || {};
    if (!mine()) { try { impl.close(); } catch (e) {} return; }
    myPeerId = info.peerId || myPeerId;
    if (role === 'host') { online = true; setOnlineUI(); }
    if (onReady) onReady(info);
  } catch (e) {
    if (!mine()) return;
    toast('Could not connect: ' + ((e && e.message) || e), true);
    dropNet(); setOnlineUI();
    if (onErr) onErr(e);
  }
}
// drop the connection and everything that only exists because of it. This never
// touches the board: endSession() decides what goes up next.
function dropNet(){
  const old = net;
  net = null;
  if (old) { try { old.send(netEnvelope('bye', {})); } catch (e) {} try { old.close(); } catch (e) {} }
  online = false; onlineRole = null; coopPeers = {}; hostPid = null; watchPartner = false;
  coRev = 0; coWaiting = []; coMissed = false; coAsked = 0; coBehind = false; coOp = 0; coPend.clear();
  for (const k in peerStacks) delete peerStacks[k];
  nextPeerNum = 2; peerNums = {}; mistakeFlagged.clear(); clearCoopNotes();
  clearUndo();
}
// The one way out of a co-op session or a match, for every exit: a button, the
// menu, a new connection, the host leaving. Ends with the player's own canvas up,
// or with `next` (an openBoard request) if they are on their way to another one.
async function endSession(next){
  dropNet();
  pvpClear();
  if (coop) exitCoop();
  setOnlineUI(); needsDraw = true;
  if (!next) return goHome();
  const ok = await openBoard(Object.assign({ diff: HOME ? HOME.diff : prefDiff() }, next));
  if (!ok && !switching && !document.getElementById('saveModal').classList.contains('show')) await goHome();
  return ok;
}
function leaveOnline(){ return endSession(); }
// a remote participant dropped: the host just loses that one (keeps hosting); a
// guest losing the host falls back to its own board
function handlePeerGone(reason, pid){
  if (!net) return;
  if (onlineRole === 'host') {
    if (!pid || !coopPeers[pid]) return;
    delete coopPeers[pid]; delete peerStacks[pid];
    netSend('left', { pid });        // the other guests have no connection to this one that could close
    toast('A player left.', true); setOnlineUI(); needsDraw = true;
    if (PVP.active) pvpPeerGone(pid);
    return;
  }
  // guest: another guest leaving just removes them; only the host leaving ends it
  if (pid && hostPid && pid !== hostPid) {
    if (coopPeers[pid]) { delete coopPeers[pid]; setOnlineUI(); needsDraw = true; }
    if (PVP.active) pvpPeerGone(pid);
    return;
  }
  if (PVP.active && PVP.phase === 'over') { dropNet(); setOnlineUI(); return; }   // the result is in; let them read it
  const match = PVP.active, lent = !!HOME && !boardHome();
  endSession().then(() => toast((reason || 'Disconnected') + (match ? ' The match is off; your own canvas is back.' : lent ? ' Your own board is back.' : ''), true));
}

// ---- transports. Interface: on('peer'|'message'|'close'|'error'), connect({role,roomId})
//      →{peerId,roomId}, send(msg) [broadcast], sendTo(pid,msg) [targeted], close(). ----
function makeEmitter(){ const h = {}; return { on(e, f){ (h[e] || (h[e] = [])).push(f); }, emit(e, ...a){ (h[e] || []).forEach(f => f(...a)); } }; }

// dev/testing transport: N tabs of the SAME browser via a shared BroadcastChannel
// (a broadcast bus, so no relay needed — everyone hears everyone).
function LoopbackNet(){
  const em = makeEmitter();
  let chan = null, myId = 'lb' + Math.random().toString(36).slice(2, 10), seen = {};
  return {
    on: em.on,
    connect({ roomId }){
      const room = roomId || ('room-' + Math.floor(Math.random() * 1e6).toString(36));
      chan = new BroadcastChannel('npxs-coop-' + room);
      chan.onmessage = e => {
        const m = e.data; if (!m || m.__from === myId) return;
        if (m.__to && m.__to !== '*' && m.__to !== myId) return;            // targeted to someone else
        if (m.__hello) { if (!seen[m.__from]) { seen[m.__from] = true; chan.postMessage({ __from: myId, __to: '*', __hello: true }); em.emit('peer', m.__from); } return; }
        if (m.__bye) { if (seen[m.__from]) { delete seen[m.__from]; } em.emit('close', m.__from); return; }
        em.emit('message', m, m.__from);
      };
      chan.postMessage({ __from: myId, __to: '*', __hello: true });
      return Promise.resolve({ peerId: myId, roomId: room });
    },
    send(msg){ if (chan) { msg.__from = myId; msg.__to = '*'; chan.postMessage(msg); } },
    sendTo(pid, msg){ if (chan) { msg.__from = myId; msg.__to = pid; chan.postMessage(msg); } },
    close(){ if (chan) { try { chan.postMessage({ __from: myId, __to: '*', __bye: true }); chan.close(); } catch (e) {} chan = null; } },
    isConnected(){ return Object.keys(seen).length > 0; },
  };
}

// PeerJS is the project's ONLY third-party code, and it is vendored rather than
// imported from a CDN: a runtime import puts whoever controls that CDN inside the
// page, with full reach over every localStorage key, and a dynamic import cannot
// carry an integrity hash to prevent it. Loaded as a script tag rather than by
// fetch/import for the same reason boards/*.js is (see BAKED.load): fetch and ESM
// imports are CORS-blocked on file://, script tags are not, so opening index.html
// straight off disk keeps working. Lazy, so a solo player never pays for it.
//   vendor/peerjs.js — peerjs 1.5.4 (peerjs.min.js, UMD; sets window.Peer)
//   sha256 ad5d8870d1e389914f9cba8d35be313c4327c69ee0a221e482e9bf7621136fe5
let peerJsPending = null;
function loadPeerJS(){
  if (window.Peer) return Promise.resolve(window.Peer);
  return peerJsPending || (peerJsPending = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'vendor/peerjs.js';
    s.async = true;
    s.onload = () => window.Peer ? res(window.Peer)
                                 : rej(new Error('the multiplayer library did not load'));
    s.onerror = () => { peerJsPending = null; s.remove(); rej(new Error('could not load the multiplayer library')); };
    document.head.appendChild(s);
  }));
}

// real transport: WebRTC P2P via PeerJS (free public broker for signaling only).
// Host's peer id IS the shareable code. STAR topology: guests connect to the host,
// which passes on the few things guests say to each other.
const NET_RELAYED = ['cursor', 'pvp-progress'];
function PeerNet(){
  const em = makeEmitter();
  let peer = null, isHost = false;
  const conns = {};                       // pid -> DataConnection
  const wire = c => {
    c.on('open', () => { conns[c.peer] = c; em.emit('peer', c.peer); });
    c.on('data', d => {
      em.emit('message', d, c.peer);
      if (!isHost || !d || typeof d !== 'object' || NET_RELAYED.indexOf(d.type) < 0 || !coopPeers[c.peer]) return;
      // Relay to the other guests — but STAMP THE TRUE ORIGIN first. A guest hears
      // everything over its single connection to the host, so without this stamp a
      // relayed guest frame is indistinguishable from one the host authored, and
      // every "only the host may do this" guard downstream would pass for any
      // guest. `src` is written by the host, over whatever the sender put there,
      // so it cannot be forged. See netOrigin().
      d.src = c.peer;
      for (const pid in conns) if (pid !== c.peer && conns[pid].open) conns[pid].send(d);
    });
    c.on('close', () => { delete conns[c.peer]; em.emit('close', c.peer); });
    c.on('error', e => em.emit('error', e));
  };
  return {
    on: em.on,
    async connect({ role, roomId }){
      isHost = role === 'host';
      const Peer = await loadPeerJS();
      const opts = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:global.stun.twilio.com:3478' }] } };
      peer = isHost ? new Peer(roomId || ('npxs-' + Math.random().toString(36).slice(2, 8)), opts) : new Peer(opts);
      await new Promise((res, rej) => { peer.on('open', res); peer.on('error', rej); });
      peer.on('error', e => em.emit('error', e));
      if (isHost) { peer.on('connection', wire); return { peerId: peer.id, roomId: peer.id }; }
      wire(peer.connect(roomId, { reliable: true }));
      return { peerId: peer.id, roomId };
    },
    send(msg){ for (const pid in conns) if (conns[pid].open) conns[pid].send(msg); },   // host→all, guest→host
    sendTo(pid, msg){ const c = conns[pid]; if (c && c.open) c.send(msg); },
    close(){ for (const pid in conns) { try { conns[pid].close(); } catch (e) {} delete conns[pid]; } try { if (peer) peer.destroy(); } catch (e) {} peer = null; },
    isConnected(){ return Object.keys(conns).length > 0; },
  };
}
