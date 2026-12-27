// ============================================================
//  VERSUS — match lifecycle
// ============================================================
// A match is scratch work on a board owned by 'match', which the save module never
// writes. The player's own canvas is stored before the match board goes up (or the
// match does not start) and is reopened from storage when it ends, however it ends.
//
//   local  — TERRITORY on one shared board (see PVP above).
//   online — RACE on separate boards. Each client builds the same puzzle and plays
//            alone; only lossy summaries cross the wire. Moves never do. What an
//            opponent may learn: your %, your regions, and WHICH tiles you have
//            decided, never whether you called one light or dark. Every client holds
//            sol[] (that is what makes separate boards possible), so an online match
//            is a race between friends, not a cheat-proof contest.
//
// Online, the host referees. Phases: 'lobby' → 'countdown' → 'live' → 'closing' →
// 'over'. Who is racing is fixed when the host presses Start. Start and end are
// given in the HOST'S clock; each guest measures its offset from that clock in the
// lobby. Nobody can stitch before the start or after the cutoff, so a tally that
// arrives late is still a tally of the same moment.
const PVP_LEAD_MS = 3000;      // countdown before the first stitch
const PVP_TALLY_MS = 3000;     // how long the host waits for final tallies
const PVP_CLAIM_MS = 1200;     // …and, after the first finisher, for an earlier one still in transit
let pvpTimers = [];
function pvpAfter(ms, fn){ const m = PVP.matchId; pvpTimers.push(setTimeout(() => { if (PVP.active && PVP.matchId === m) fn(); }, Math.max(0, ms))); }

// the owner tokens competing, in a stable display order
function pvpSeatTokens(){
  if (PVP.mode === 'local') return players.map(p => 'L' + p.id);
  return ['me', ...(PVP.roster || peerIds())];
}
function pvpLabel(tok){
  if (tok === 'me') return 'You';
  if (typeof tok === 'string' && tok[0] === 'L') return 'P' + ((+tok.slice(1) || 0) + 1);
  return peerLabel(tok);
}
function pvpColor(tok){
  const k = PVP.seats.indexOf(tok);
  return PLAYER_COLOR[(k < 0 ? 0 : k) % PLAYER_COLOR.length];
}
function pvpRegionsTotal(){ return REG_COUNT; }

// Put a blank match board up. cfg: { mode, rule, target, matchId, board }, where
// `board` is a decoded code naming the puzzle (default: the one on screen).
// Resolves false, with nothing changed, if the player's own canvas could not be
// stored or the match board could not be built.
async function pvpBegin(cfg){
  if (PVP.active || (!generated && !cfg.board)) return false;
  const d = blankPayload(cfg.board || decodeCode(exportCode(true)));
  if (!(await openBoard({ map: d.map, seed: d.seed, diff: d.diff, data: d, owner: 'match', quick: true, retry: cfg.retry }))) return false;
  PVP.active = true;
  PVP.mode = cfg.mode;
  PVP.matchId = cfg.matchId || ((Date.now() ^ (Math.random() * 0xffffff)) >>> 0);
  PVP.rule = cfg.rule || 'full';
  PVP.target = Math.max(1, cfg.target | 0);
  PVP.phase = cfg.mode === 'local' ? 'live' : 'lobby';
  PVP.claim = new Int16Array(REG_COUNT).fill(-1);
  PVP.roster = null; PVP.offset = 0; PVP.opp = {}; PVP.ready = {}; PVP.claims = {}; PVP.result = null; PVP.scores = {};
  PVP.seats = pvpSeatTokens();
  PVP.startAt = performance.now();
  PVP.endsAt = cfg.mode === 'local' && PVP.rule === 'timed' ? PVP.startAt + PVP.target * 1000 : 0;
  if (PVP.endsAt) pvpAfter(PVP.target * 1000, pvpTimeUp);
  recomputeScores();
  document.body.classList.add('versus');
  buildPvpBar();
  updateHUD(); updateUndoBtn();
  boardGen++; needsDraw = true;
  return true;
}
// end the match and show the scoreboard. `winner` null = a draw.
function pvpFinish(winner, scores){
  if (!PVP.active || PVP.phase === 'over') return;
  if (!scores) { recomputeScores(); scores = pvpStandings(); }
  PVP.phase = 'over';
  PVP.result = { winner: winner == null ? null : winner, scores };
  updatePvpBar();
  showPvpResult();
  needsDraw = true;
}
// take the match down: state, timers and chrome. The board is endSession()'s job.
function pvpClear(){
  for (const t of pvpTimers) clearTimeout(t);
  pvpTimers = [];
  pvpLobbyStage = 'setup'; pvpLobbyCfg = null;
  document.getElementById('pvpLobbyModal').classList.remove('show');
  if (!PVP.active) return;
  PVP.active = false; PVP.phase = 'off'; PVP.mode = null;
  PVP.claim = null; PVP.seats = []; PVP.scores = {}; PVP.opp = {}; PVP.ready = {}; PVP.claims = {};
  PVP.roster = null; PVP.result = null; PVP.endsAt = 0;
  document.body.classList.remove('versus');
  document.getElementById('pvpResultModal').classList.remove('show');
  clearPvpBar(); clearPvpMinimap();
  boardGen++;
}

// ---- standings: one ranking for the bar, the badge, the referee and the result ----
// Locally everyone shares a board, so only regions and tiles distinguish seats;
// online, an opponent's row is whatever they last sent.
function pvpStat(tok){
  if (PVP.result && PVP.result.scores[tok]) return Object.assign({ seen: true }, PVP.result.scores[tok]);
  if (PVP.mode === 'online' && tok !== 'me') {
    const o = PVP.opp[tok] || {};
    return { regions: o.regions | 0, tiles: o.tiles | 0, pct: o.pct | 0, seen: !!o.at };
  }
  const s = PVP.scores[tok] || { regions: 0, tiles: 0 };
  return { regions: s.regions | 0, tiles: s.tiles | 0, pct: PVP.mode === 'online' ? hudPct : 0, seen: true };
}
function pvpStandings(){
  const s = {};
  for (const tok of PVP.seats) { const st = pvpStat(tok); s[tok] = { regions: st.regions, tiles: st.tiles, pct: st.pct }; }
  return s;
}
// regions first, correct tiles break the tie
function pvpCompare(a, b){ const A = pvpStat(a), B = pvpStat(b); return (B.regions - A.regions) || (B.tiles - A.tiles); }
function pvpRanking(){ return PVP.seats.slice().sort(pvpCompare); }
// the seat that is strictly ahead, or null: level scores, 0–0 included, are a draw
function pvpLeader(){
  const r = pvpRanking();
  if (!r.length) return null;
  const top = pvpStat(r[0]);
  if (!top.regions && !top.tiles) return null;
  return r.length > 1 && pvpCompare(r[0], r[1]) === 0 ? null : r[0];
}

// Called whenever a region is claimed.
function pvpCheckEnd(){
  if (!pvpLive()) return;
  const full = regionDone.length && regionDone.every(Boolean);
  if (PVP.mode === 'online') {
    const mine = PVP.scores.me || { regions: 0 };
    if (!full && !(PVP.rule === 'regions' && mine.regions >= PVP.target)) return;
    if (PVP.claims.me) return;
    const at = pvpHostTime(performance.now());
    PVP.claims.me = at;
    if (onlineRole === 'host') pvpClaim('me', at);
    else netSendTo(hostPid, 'pvp-done', Object.assign({ matchId: PVP.matchId, at }, pvpMine()));
    return;
  }
  if (PVP.rule === 'regions')
    for (const o of PVP.seats) if (((PVP.scores[o] || {}).regions || 0) >= PVP.target) { pvpFinish(o); return; }
  if (full) pvpFinish(pvpLeader());   // nothing left to contest: the standing leader takes it
}

let pvpScoreNext = 0;
// driven from loop(): a 2Hz scoreboard refresh (ownerCorrectCount is O(N), far too
// heavy per stitch) plus the clock. The match itself runs on timers, so it starts
// and ends on time in a background tab too.
function pvpTick(now){
  if (!PVP.active) return;
  if (PVP.phase === 'countdown' || PVP.rule === 'timed') updatePvpClock(now);
  if (PVP.phase !== 'live' || now < pvpScoreNext) return;
  pvpScoreNext = now + 500;
  recomputeScores();
  updatePvpBar();
  pvpMaybeSendProgress(now);
}
// the whistle: no stitch counts from here on
function pvpTimeUp(){
  if (PVP.phase !== 'live') return;
  recomputeScores();
  if (PVP.mode === 'local') { pvpFinish(pvpLeader()); return; }
  PVP.phase = 'closing';
  updatePvpBar();
  if (onlineRole === 'join') { netSendTo(hostPid, 'pvp-final', Object.assign({ matchId: PVP.matchId }, pvpMine())); return; }
  pvpAfter(PVP_TALLY_MS, () => pvpDeclare(pvpLeader()));
  pvpMaybeDeclare();
}

// ============================================================
//  VERSUS — scoreboard, minimap panel and result screen
// ============================================================
// DOM, not canvas: the scoreboard is text that changes twice a second, and draw()
// repaints only when needsDraw is set. The one thing that DOES belong on the canvas
// is the claimed-region border, drawn in drawViewport.
function pvpRuleText(cfg){
  const r = cfg || PVP;
  if (r.rule === 'regions') return 'First to ' + r.target + ' regions';
  if (r.rule === 'timed')   return 'Most regions in ' + Math.round(r.target / 60) + ' min';
  return r.mode === 'online' ? 'First to finish the whole canvas' : 'Whole canvas, most regions wins';
}
function buildPvpBar(){
  const bar = document.getElementById('pvpBar');
  if (!bar) return;
  bar.innerHTML = '';
  for (const tok of PVP.seats) {
    const el = document.createElement('div');
    el.className = 'pvpSeat' + (tok === 'me' || (PVP.mode === 'local' && tok === 'L0') ? ' mine' : '');
    el.dataset.seat = tok;
    el.innerHTML = '<span class="ps-dot"></span><span class="ps-name"></span>'
                 + '<span class="ps-num"></span><span class="ps-sub"></span>';
    el.querySelector('.ps-dot').style.background = pvpColor(tok);
    el.querySelector('.ps-name').textContent = pvpLabel(tok);
    bar.appendChild(el);
  }
  const c = document.createElement('div');
  c.id = 'pvpClock';
  bar.appendChild(c);
  bar.style.display = '';
  updatePvpBar();
  if (PVP.mode === 'online') buildPvpPanel();
}
function updatePvpBar(){
  const bar = document.getElementById('pvpBar');
  if (!bar || !PVP.active) return;
  const lead = pvpLeader();
  for (const el of bar.querySelectorAll('.pvpSeat')) {
    const tok = el.dataset.seat, st = pvpStat(tok);
    el.querySelector('.ps-num').textContent = st.regions + (PVP.rule === 'regions' ? '/' + PVP.target : '');
    el.querySelector('.ps-sub').textContent = PVP.mode === 'online'
      ? (st.seen ? st.pct + '%' : '…')
      : st.tiles + ' tiles';
    el.classList.toggle('lead', tok === lead);
  }
  updatePvpClock(performance.now());
  if (PVP.mode === 'online') updatePvpPanel();
}
function updatePvpClock(now){
  const clock = document.getElementById('pvpClock');
  if (!clock) return;
  let txt = '', urgent = false;
  if (PVP.phase === 'countdown') txt = 'Starts in ' + Math.max(1, Math.ceil((PVP.startAt - now) / 1000));
  else if (PVP.phase === 'closing') txt = 'Counting up…';
  else if (PVP.rule === 'regions') txt = 'First to ' + PVP.target;
  else if (PVP.rule === 'timed' && PVP.endsAt) {
    const left = Math.max(0, PVP.endsAt - now);
    txt = fmtTime(left + 999); urgent = left < 30000;
  }
  if (clock.dataset.txt === txt) return;
  clock.dataset.txt = txt;
  clock.innerHTML = (PVP.rule === 'timed' && PVP.phase === 'live' ? ic('timer') + ' ' : '') + txt;
  clock.style.display = txt ? '' : 'none';
  clock.classList.toggle('urgent', urgent);
}
function clearPvpBar(){
  const bar = document.getElementById('pvpBar');
  if (bar) { bar.innerHTML = ''; bar.style.display = 'none'; }
  const p = document.getElementById('pvpPanel');
  if (p) p.style.display = 'none';
}

// ---- online opponent panel + decided-tiles minimap ----
let pvpMiniSel = null;      // which opponent the minimap is showing
function buildPvpPanel(){
  const p = document.getElementById('pvpPanel');
  if (!p) return;
  const rows = document.getElementById('pvpOppRows');
  rows.innerHTML = '';
  for (const tok of PVP.seats) {
    if (tok === 'me') continue;
    const el = document.createElement('div');
    el.className = 'pvpOpp';
    el.dataset.seat = tok;
    el.innerHTML = '<span class="ps-dot"></span><span class="po-name"></span><span class="po-num"></span>';
    el.querySelector('.ps-dot').style.background = pvpColor(tok);
    el.querySelector('.po-name').textContent = pvpLabel(tok);
    el.onclick = () => { pvpMiniSel = tok; updatePvpPanel(); };
    rows.appendChild(el);
  }
  if (PVP.seats.indexOf(pvpMiniSel) < 0) pvpMiniSel = PVP.seats.find(t => t !== 'me') || null;
  p.style.display = PVP.seats.length > 1 ? '' : 'none';
  document.getElementById('pvpMiniCap').textContent =
    'Tiles they have decided. Which colour they chose is never shown.';
  updatePvpPanel();
}
function updatePvpPanel(){
  const p = document.getElementById('pvpPanel');
  if (!p || p.style.display === 'none') return;
  for (const el of p.querySelectorAll('.pvpOpp')) {
    const tok = el.dataset.seat, st = pvpStat(tok);
    el.querySelector('.po-num').textContent = st.seen ? (st.pct + '% · ' + st.regions + '/' + pvpRegionsTotal()) : 'connecting…';
    el.classList.toggle('sel', tok === pvpMiniSel);
  }
  pvpRenderMini(pvpMiniSel);
}
function clearPvpMinimap(){ pvpMiniSel = null; }
// Paint the opponent's DECIDED mask over this board's own region partition (which
// is identical on every client — the partition is keyed by map, not seed). We read
// regionOf/regionTint and the received mask, and deliberately never touch sol[] or
// cellCol[]: that is what makes the minimap incapable of leaking light-vs-dark,
// however long you stare at it.
function pvpRenderMini(tok){
  const cv = document.getElementById('pvpMini');
  if (!cv || !tok) return;
  const o = PVP.opp[tok];
  const cell = Math.max(1, Math.min(4, Math.round(240 / Math.max(GW, GH))));
  if (cv.width !== GW * cell || cv.height !== GH * cell) { cv.width = GW * cell; cv.height = GH * cell; }
  const g = cv.getContext('2d');
  g.fillStyle = C.boardEdge || '#eee';
  g.fillRect(0, 0, cv.width, cv.height);
  const mask = o && o.mask;
  const col = pvpColor(tok);
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
    const i = y * GW + x, r = regionOf[i];
    if (r < 0) continue;
    g.fillStyle = (mask && mask[i]) ? col : (regionTint[r] || '#ddd');
    g.globalAlpha = (mask && mask[i]) ? 0.85 : 1;
    g.fillRect(x * cell, y * cell, cell, cell);
  }
  g.globalAlpha = 1;
}

// ---- result screen ----
function showPvpResult(){
  const res = PVP.result;
  document.getElementById('pvpResultRule').textContent = pvpRuleText();
  const mine = PVP.mode === 'online' ? 'me' : 'L0';
  const t = document.getElementById('pvpResultTitle');
  if (res.winner == null) t.textContent = 'A dead heat';
  else if (res.winner === mine) t.innerHTML = ic('trophy') + (PVP.mode === 'online' ? ' You win' : ' P1 wins');
  else t.textContent = pvpLabel(res.winner) + ' wins';
  const wrap = document.getElementById('pvpStandings');
  wrap.innerHTML = '';
  // a race can be won by finishing first with fewer tiles, so the winner leads
  const order = pvpRanking().sort((a, b) => (b === res.winner) - (a === res.winner));
  for (const tok of order) {
    const s = pvpStat(tok);
    const row = document.createElement('div');
    row.className = 'pvpStandRow' + (tok === res.winner ? ' win' : '');
    row.innerHTML = '<span class="ps-dot"></span><span class="psr-name"></span>'
                  + '<span class="psr-sc"></span><span class="psr-sub"></span>';
    row.querySelector('.ps-dot').style.background = pvpColor(tok);
    row.querySelector('.psr-name').textContent = pvpLabel(tok);
    row.querySelector('.psr-sc').textContent = s.regions + (s.regions === 1 ? ' region' : ' regions');
    row.querySelector('.psr-sub').textContent = s.tiles + ' tiles';
    wrap.appendChild(row);
  }
  document.getElementById('pvpResultModal').classList.add('show');
}

// ---- match lobby ----
// One surface for both shapes. Local just confirms the rules and starts. Online is
// a two-step: open the room (so a code exists), then start once everyone in it has
// built the board. That can take a while on a custom weave, so the host sees who
// is still building and can go on without them, by saying so.
let pvpLobbyCfg = null, pvpLobbyStage = 'setup';
async function openPvpLobby(cfg){
  const isLocal = cfg.mode === 'local';
  if (!isLocal && !(await pvpBegin({ mode: 'online', rule: cfg.rule, target: cfg.target, retry: () => openPvpLobby(cfg) }))) return;
  pvpLobbyCfg = cfg;
  pvpLobbyStage = 'setup';
  document.getElementById('pvpLobbyTitle').textContent = isLocal ? 'Local versus' : 'Online versus';
  document.getElementById('pvpLobbyBlurb').textContent = isLocal
    ? 'One canvas for ' + cfg.players + ' players. Every region goes to whoever stitched the most of it. Grab the last tile and you can steal one. ' + pvpRuleText(cfg) + '.'
    : 'You and your rivals each get your own copy of this exact canvas. You will see their pace, never their answers. ' + pvpRuleText(cfg) + '. '
      + 'Everyone scores their own board and reports it, so a match runs on the honour system. Play it with people you would lend a pen to.';
  document.getElementById('pvpLobbyOnline').style.display = isLocal ? 'none' : '';
  document.getElementById('pvpLobbyRoom').style.display = 'none';
  document.getElementById('pvpLoopWrap').style.display = '';
  const warn = document.getElementById('pvpLobbyWarn');
  if (isCustomSeed(currentMap, SEED)) {
    warn.style.display = '';
    warn.textContent = 'This canvas is on a custom weave, so it is not one of the boards that ship pre-built. Everyone will have to generate it, which can take a while.';
  } else warn.style.display = 'none';
  const start = document.getElementById('pvpLobbyStart');
  start.textContent = isLocal ? 'Start the match' : 'Open the room';
  start.disabled = false;
  if (!isLocal) document.getElementById('pvpLoopback').checked = document.getElementById('onlineLoopback').checked;
  document.getElementById('pvpLobbyModal').classList.add('show');
}
function pvpLobbyRefresh(){
  const seats = document.getElementById('pvpLobbySeats');
  if (!seats || pvpLobbyStage !== 'waiting') return;
  seats.innerHTML = '';
  const list = ['me', ...peerIds()];
  for (const tok of list) {
    const row = document.createElement('div');
    row.className = 'pvpSeatRow';
    const ready = tok === 'me' || !!PVP.ready[tok];
    row.innerHTML = '<span class="ps-dot"></span><span class="psr-name"></span><span class="psr-state"></span>';
    row.querySelector('.ps-dot').style.background = PLAYER_COLOR[list.indexOf(tok) % PLAYER_COLOR.length];
    row.querySelector('.psr-name').textContent = tok === 'me' ? 'You (host)' : peerLabel(tok);
    const st = row.querySelector('.psr-state');
    st.textContent = ready ? 'ready' : 'building the canvas…';
    st.classList.toggle('ok', ready);
    if (!ready) {
      const b = document.createElement('button');
      b.className = 'psr-drop'; b.textContent = 'Play without them';
      b.onclick = () => pvpDrop(tok);
      row.appendChild(b);
    }
    seats.appendChild(row);
  }
  const rivals = peerIds(), all = rivals.length > 0 && rivals.every(p => PVP.ready[p]);
  const start = document.getElementById('pvpLobbyStart');
  start.disabled = !all;
  start.textContent = all ? 'Start the match' : rivals.length ? 'Waiting for everyone…' : 'Waiting for a rival…';
}
function pvpDrop(pid){
  netSendTo(pid, 'pvp-cancel', { reason: 'The host is starting without you.' });
  delete coopPeers[pid]; delete PVP.ready[pid];
  setOnlineUI(); pvpLobbyRefresh();
}
async function pvpLobbyAdvance(){
  const cfg = pvpLobbyCfg;
  if (!cfg) return;
  const start = document.getElementById('pvpLobbyStart');
  if (cfg.mode === 'local') {
    document.getElementById('pvpLobbyModal').classList.remove('show');
    startPvpLocal(cfg.players, cfg.rule, cfg.target);
    return;
  }
  if (pvpLobbyStage === 'setup') {
    document.getElementById('onlineLoopback').checked = document.getElementById('pvpLoopback').checked;
    document.getElementById('pvpLoopWrap').style.display = 'none';
    maxGuests = Math.max(1, Math.min(3, cfg.guests | 0));
    pvpLobbyStage = 'waiting';
    document.getElementById('pvpLobbyRoom').style.display = '';
    document.getElementById('pvpLobbyCode').value = '';
    pvpLobbyRefresh();
    startNet(chosenTransport(), 'host', null,
      info => { document.getElementById('pvpLobbyCode').value = info.roomId || ''; setOnlineUI(); pvpLobbyRefresh(); },
      () => {
        pvpLobbyStage = 'setup';
        document.getElementById('pvpLobbyRoom').style.display = 'none';
        document.getElementById('pvpLobbyWarn').style.display = '';
        document.getElementById('pvpLobbyWarn').textContent = 'Could not open the room. Try again.';
        start.disabled = false; start.textContent = 'Open the room';
      });
    return;
  }
  const rivals = peerIds();
  if (!rivals.length || !rivals.every(p => PVP.ready[p])) { pvpLobbyRefresh(); return; }
  document.getElementById('pvpLobbyModal').classList.remove('show');
  PVP.roster = rivals;             // from here on nobody joins, and only these can win
  const startAt = performance.now() + PVP_LEAD_MS;
  netSend('pvp-start', { matchId: PVP.matchId, rule: PVP.rule, target: PVP.target, startAt, lead: PVP_LEAD_MS, roster: rivals });
  pvpArm(startAt);
}
// start (and, in a timed match, end) at these moments of THIS page's clock
function pvpArm(startAt){
  PVP.phase = 'countdown';
  PVP.startAt = startAt;
  PVP.endsAt = PVP.rule === 'timed' ? startAt + PVP.target * 1000 : 0;
  PVP.seats = pvpSeatTokens();
  pvpSendNext = 0; pvpLast = '';
  recomputeScores();
  buildPvpBar();
  pvpSchedule();
}
// Called again when a better clock reading moves the start: a timer set for the old
// moment finds it is too early and leaves it to the new one.
function pvpSchedule(){
  const at = (t, fn) => pvpAfter(Math.max(0, t() - performance.now()), () => { if (performance.now() >= t() - 5) fn(); });
  at(() => PVP.startAt, () => {
    if (PVP.phase !== 'countdown') return;
    PVP.phase = 'live'; needsDraw = true;
    updatePvpBar();
    toast('Go! ' + pvpRuleText(), true);
  });
  if (PVP.endsAt) at(() => PVP.endsAt, pvpTimeUp);
}
function pvpLobbyAbort(){
  if (pvpLobbyStage === 'waiting' && net) netSend('pvp-cancel', { reason: 'The host cancelled the match.' });
  const up = PVP.active;
  pvpClear();
  if (up || net) endSession();
}
async function startPvpLocal(n, rule, target){
  startCoop(n);
  if (!(await pvpBegin({ mode: 'local', rule, target, retry: () => startPvpLocal(n, rule, target) }))) { exitCoop(); return; }
  toast('Versus: ' + pvpRuleText() + '. Others: press a controller button to join.', true);
}

// ============================================================
//  VERSUS NET — separate boards, lossy summaries, host referee
// ============================================================
// ---- decided-mask codec: bitmask → run-length → base64 ----
// Keyed on `state[i] !== 0` alone, so it reads identically for light, dark, right
// and wrong. A raw mask is N bits (7.2 KB at the 320x180 ceiling); play is
// spatially clustered, so run-lengths usually compress it hard, and when they do
// not we send the packed bits, so a frame can never grow beyond the raw size.
function pvpEncodeMask(){
  const bits = new Uint8Array(N);
  for (let i = 0; i < N; i++) bits[i] = state[i] !== 0 ? 1 : 0;
  const packed = packBits(bits, N);
  const runs = [];
  let cur = 0, run = 0;                 // always starts with a run of 0-bits
  for (let i = 0; i < N; i++) {
    if (bits[i] === cur) { run++; continue; }
    runs.push(run); cur ^= 1; run = 1;
  }
  runs.push(run);
  const out = [];
  for (const r of runs) { let v = r; do { let b = v & 0x7f; v >>>= 7; out.push(v ? (b | 0x80) : b); } while (v); }
  if (out.length >= packed.length) return { raw: 1, d: bytesToB64(packed) };
  return { raw: 0, d: bytesToB64(Uint8Array.from(out)) };
}
function pvpDecodeMask(frame){
  if (!frame || typeof frame.d !== 'string' || frame.d.length > 65536) return null;
  const b = b64ToBytes(frame.d);
  if (!b) return null;
  if (frame.raw) return unpackBits(b, N);
  const out = new Uint8Array(N);
  let i = 0, p = 0, cur = 0;
  while (p < b.length && i < N) {
    let v = 0, sh = 0, byte;
    do { byte = b[p++]; v |= (byte & 0x7f) << sh; sh += 7; } while (byte & 0x80 && p < b.length);
    const end = Math.min(N, i + v);
    if (cur) out.fill(1, i, end);
    i = end; cur ^= 1;
  }
  return out;
}

// ---- progress broadcast ----
let pvpSendNext = 0, pvpLast = '';
function pvpMine(){ const s = PVP.scores.me || { regions: 0, tiles: 0 }; return { regions: s.regions, tiles: s.tiles, pct: boardPercent() }; }
function pvpMaybeSendProgress(now){
  if (PVP.mode !== 'online' || !online || !net || now < pvpSendNext) return;
  pvpSendNext = now + 1200;
  const mine = pvpMine(), m = pvpEncodeMask(), key = mine.regions + '|' + mine.tiles + '|' + m.d;
  if (key === pvpLast) return;            // nothing at all has changed, not even one tile
  pvpLast = key;
  netSend('pvp-progress', Object.assign({ matchId: PVP.matchId, raw: m.raw, d: m.d }, mine));
}
// record what a rival reports about its own board
function pvpNote(pid, d){
  const o = PVP.opp[pid] || (PVP.opp[pid] = {});
  o.regions = Math.max(0, d.regions | 0); o.tiles = Math.max(0, d.tiles | 0);
  o.pct = Math.max(0, Math.min(100, d.pct | 0)); o.at = Date.now();
}

function onPvpMessage(type, d, origin, asHost, asGuest){
  if (type === 'pvp-setup') { if (asGuest && !PVP.active && netCodeOK(d.code)) pvpGuestSetup(d); return; }
  if (type === 'pvp-cancel') {
    if (!asGuest) return;
    toast((typeof d.reason === 'string' && d.reason.slice(0, 160)) || 'The host ended the match.', true);
    if (PVP.phase !== 'over') endSession();
    return;
  }
  if (!PVP.active || PVP.mode !== 'online' || d.matchId !== PVP.matchId) return;
  const racing = !!PVP.roster && PVP.roster.indexOf(origin) >= 0;
  switch (type) {
    case 'pvp-ping':  if (asHost) netSendTo(origin, 'pvp-pong', { matchId: PVP.matchId, t: d.t, h: performance.now() }); break;
    case 'pvp-pong':  if (asGuest) pvpClockSample(d); break;
    case 'pvp-ready': if (asHost && PVP.phase === 'lobby') { PVP.ready[origin] = true; pvpLobbyRefresh(); } break;
    case 'pvp-start': if (asGuest && PVP.phase === 'lobby') pvpGuestStart(d); break;
    case 'pvp-progress':
      if (!racing || PVP.phase === 'over' || (PVP.opp[origin] && PVP.opp[origin].final)) break;
      pvpNote(origin, d);
      PVP.opp[origin].mask = pvpDecodeMask(d);
      updatePvpBar();
      break;
    case 'pvp-done': {      // "I met the rule at this moment"
      if (!asHost || !racing || PVP.phase !== 'live') break;
      pvpNote(origin, d);
      const now = performance.now(), at = Math.max(PVP.startAt, now - PVP_TALLY_MS, Math.min(now, +d.at || now));
      if (!PVP.claims[origin]) pvpClaim(origin, at);
      break;
    }
    case 'pvp-final':
      if (!asHost || !racing || PVP.phase === 'over') break;
      pvpNote(origin, d);
      PVP.opp[origin].final = true;
      pvpMaybeDeclare();
      break;
    case 'pvp-result': {
      if (!asGuest) break;
      // The host keys the result from ITS seat: 'me' is the host and this guest is
      // its peer id. Re-key it to ours before showing it.
      const src = (d.scores && typeof d.scores === 'object') ? d.scores : {}, scores = {};
      for (const k of Object.keys(src).slice(0, NET_MAX_PEERS + 1)) {
        const tok = fromHost(k), v = src[k] || {};
        if (tok) scores[tok] = { regions: v.regions | 0, tiles: v.tiles | 0, pct: v.pct | 0 };
      }
      PVP.seats = PVP.seats.filter(t => scores[t]);
      for (const k of Object.keys(scores)) if (PVP.seats.indexOf(k) < 0) PVP.seats.push(k);
      pvpFinish(d.winner == null ? null : fromHost(d.winner), scores);
      break;
    }
  }
}

// ---- the host is the referee ----
function pvpInvite(pid){
  netSendTo(pid, 'pvp-setup', { matchId: PVP.matchId, rule: PVP.rule, target: PVP.target, code: exportCode(true) });
  PVP.seats = pvpSeatTokens(); buildPvpBar(); pvpLobbyRefresh();
  toast('A rival is joining your match.', true);
}
// someone met the rule. Give an earlier finisher's message time to arrive, then
// award the earliest; two at the very same moment is a draw.
let pvpClaimRound = 0;
function pvpClaim(tok, at){
  const first = !Object.keys(PVP.claims).some(k => k !== tok);
  PVP.claims[tok] = at;
  if (!first) return;
  const round = ++pvpClaimRound;   // if every claimant leaves, the next claim gets a full wait of its own
  pvpAfter(PVP_CLAIM_MS, () => {
    if (PVP.phase !== 'live' || round !== pvpClaimRound) return;
    recomputeScores();
    const c = Object.keys(PVP.claims).filter(k => k === 'me' || PVP.roster.indexOf(k) >= 0).sort((a, b) => PVP.claims[a] - PVP.claims[b]);
    if (!c.length) return;
    pvpDeclare(c.length > 1 && PVP.claims[c[0]] === PVP.claims[c[1]] ? null : c[0]);
  });
}
function pvpMaybeDeclare(){
  if (onlineRole === 'host' && PVP.phase === 'closing' && PVP.roster.every(p => PVP.opp[p] && PVP.opp[p].final)) pvpDeclare(pvpLeader());
}
function pvpDeclare(winner){
  if (!PVP.active || PVP.phase === 'over') return;
  const scores = pvpStandings();
  netSend('pvp-result', { matchId: PVP.matchId, winner: winner == null ? null : winner, scores });
  pvpFinish(winner, scores);
}
function pvpPeerGone(pid){
  delete PVP.opp[pid]; delete PVP.ready[pid]; delete PVP.claims[pid];
  if (PVP.roster) PVP.roster = PVP.roster.filter(p => p !== pid);
  if (PVP.phase === 'over') return;
  PVP.seats = pvpSeatTokens();
  // the last rival left mid-race: a race with one runner has no result
  if (PVP.roster && !PVP.roster.length && onlineRole === 'host') {
    endSession().then(() => toast('Your rival left. The match is off; your own canvas is back.', true));
    return;
  }
  if (PVP.claim) PVP.claim = PVP.claim.map(v => v > 0 ? -1 : v);
  buildPvpBar(); pvpLobbyRefresh(); pvpMaybeDeclare();
}

// ---- guest side of the handshake ----
// The guest's clock runs at its own offset from the host's. Several round trips,
// keeping the quickest, pin it down to about half that round trip.
let pvpBestRtt = Infinity;
function pvpHostTime(t){ return t + (PVP.offset || 0); }
function pvpClockSample(d){
  const now = performance.now(), rtt = now - d.t;
  if (!(rtt >= 0) || !isFinite(d.h) || rtt >= pvpBestRtt) return;
  pvpBestRtt = rtt;
  PVP.offset = d.h - (d.t + rtt / 2);
  if (PVP.phase !== 'countdown') return;
  PVP.startAt = pvpGuestStartAt();
  if (PVP.endsAt) PVP.endsAt = PVP.startAt + PVP.target * 1000;
  pvpSchedule();
}
// the host's start, on this page's clock
let pvpHostStart = 0;
function pvpGuestStartAt(){
  const now = performance.now();
  return Math.max(now - 5000, Math.min(now + 15000, pvpHostStart - PVP.offset));
}
async function pvpGuestSetup(d){
  const link = net, here = () => net === link && onlineRole === 'join';
  const quit = msg => { if (here()) { if (msg) toast(msg, true); leaveOnline(); } };
  const board = decodeCode(d.code);
  if (!board) { quit('Could not read the match board.'); return; }
  if (mapLockedOut(board.map) && !(await unlockMap(board.map))) { quit('That canvas is private. It needs its access code to open.'); return; }
  if (!here()) return;
  if (!payloadFits(board)) { quit('The host’s canvas does not match yours. Refresh both games and try again.'); return; }
  const rule = ['full', 'regions', 'timed'].indexOf(d.rule) < 0 ? 'full' : d.rule;
  const ok = await pvpBegin({ mode: 'online', matchId: d.matchId, rule, target: d.target, board, retry: () => { if (here()) pvpGuestSetup(d); } });
  if (!here()) return;
  if (!ok) { if (!document.getElementById('saveModal').classList.contains('show') && !switching) quit(); return; }
  online = true;
  pvpBestRtt = Infinity;
  const ping = () => netSendTo(hostPid, 'pvp-ping', { matchId: PVP.matchId, t: performance.now() });
  for (let k = 0; k < 6; k++) pvpAfter(k * 120, ping);
  // this device has just built a board and may still be catching its breath: keep
  // measuring until the first stitch, so that one calm round trip is enough
  const again = () => pvpAfter(PVP.phase === 'countdown' ? 250 : 1000, () => { if (PVP.phase === 'lobby' || PVP.phase === 'countdown') { ping(); again(); } });
  again();
  document.getElementById('onlineModal').classList.remove('show');   // the join panel has done its job
  setOnlineUI();
  pvpAfter(300, () => netSendTo(hostPid, 'pvp-ready', { matchId: PVP.matchId }));
  toast('Ready. Waiting for the host to start the match…', true);
}
function pvpGuestStart(d){
  if (!isFinite(d.startAt) || !Array.isArray(d.roster)) return;
  const now = performance.now(), lead = Math.max(0, Math.min(10000, +d.lead || 0));
  if (pvpBestRtt === Infinity) PVP.offset = (d.startAt - lead) - now;   // no sample made it: assume no delay
  // everyone but us, the host first; names on the wire are the host's
  PVP.roster = [hostPid, ...d.roster.slice(0, NET_MAX_PEERS).map(fromHost).filter(t => t && t !== 'me')];
  pvpHostStart = d.startAt;
  pvpArm(pvpGuestStartAt());
  netSendTo(hostPid, 'pvp-ping', { matchId: PVP.matchId, t: performance.now() });
}
