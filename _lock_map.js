#!/usr/bin/env node
/* ============================================================================
 * _lock_map.js — seal a map's content behind an access code (CLAUDE.md §7e).
 *
 *   LOCK_PIN=<code> node _lock_map.js <id> --from <dir>          # write locked/<id>.js
 *   LOCK_PIN=<code> node _lock_map.js <id> --from <dir> --check  # prove the shipped file
 *
 * <dir> is a checkout where the map was released the ORDINARY way, in plain text
 * (a scratch worktree that ran `node _release_map.js …` — insert, audited bake,
 * fold, byte-isolation gate). This tool takes that map's finished records out of
 * it:
 *   the MAPS row's image constant      → img
 *   HAND_LAYOUTS[layout]               → layout   (partition + plots)
 *   MAP_QUOTES[id]                     → quotes
 *   BAKED_SOL[id]  (+ BAKED_COMPAT)    → sol      (the 1-bit solution IS a silhouette of the photo)
 *   boards/<id>.js                     → clue     (all five tiers)
 * and seals them as ONE AES-256-GCM ciphertext (key = PBKDF2-SHA256 of the code,
 * random salt + IV, AAD = the map id) in locked/<id>.js. The page decrypts it
 * with WebCrypto and installs the pieces back into those same tables
 * (lockInstall), so the board a player gets is byte-for-byte the audited one.
 *
 * The code is read from the LOCK_PIN environment variable and never written
 * anywhere. Nothing else in this repo should hold it either.
 *
 * --check decrypts the shipped locked/<id>.js with LOCK_PIN and asserts it equals
 * what <dir> holds, and that it was baked at the GEN_COMPAT index.html is at — run it whenever either side changes.
 * ==========================================================================*/
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const lib = require('./_map_lib.js');

const ITER = 600000;          // OWASP 2023 floor for PBKDF2-HMAC-SHA256
const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };
const flag = k => args.includes('--' + k);
const ROOT = path.resolve(opt('root') || __dirname);   // --root: another copy of the game (used by _check_tools.js)
const id = args.find((a, i) => !a.startsWith('--') && !(i > 0 && /^--(from|root)$/.test(args[i - 1])));
const from = opt('from');
const die = m => { console.error('! ' + m); process.exit(1); };
if (!id || !lib.ID_RE.test(id) || !from) die('usage: LOCK_PIN=<code> node _lock_map.js <id> --from <dir> [--check]');
const PIN = process.env.LOCK_PIN;
if (!PIN || /\s/.test(PIN)) die('set LOCK_PIN to the access code (no spaces)');

// ---- the plain-text records out of <dir> ------------------------------------
function readPlain(dir){
  const html = lib.toLF(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'));
  const L = html.split('\n');
  const row = lib.mapsRows(L).rows.find(r => r.id === id);
  if (!row) die(id + ' is not in ' + dir + '/index.html MAPS');
  if (!row.src) die(id + ': MAPS row has no image constant');
  const m = new RegExp('^const ' + row.src + ' = (["\'])', 'm').exec(html);
  if (!m) die(id + ': image constant ' + row.src + ' not found');
  const img = lib.parseJsString ? lib.parseJsString(html, m.index + m[0].length - 1).value
                                : html.slice(m.index + m[0].length, html.indexOf(m[1], m.index + m[0].length));
  if (!/^data:image\/[a-z+]+;base64,/.test(img)) die(id + ': image is not a base64 data URI');
  const rec = (table, key) => {
    const b = lib.findBlock(L, table);
    if (!b) die(table + ' not found');
    const ls = lib.recordLines(L, b, key);
    if (ls.length !== 1) die(table + '[' + key + ']: expected one record, found ' + ls.length);
    const v = lib.recordJSON(L[ls[0]]);
    if (!v) die(table + '[' + key + ']: not a one-line JSON record');
    return v;
  };
  const layout = rec('HAND_LAYOUTS', row.layout || id);
  const quotes = rec('MAP_QUOTES', id);
  const solRec = rec('BAKED_SOL', id);
  const solCompat = lib.constNum(html, 'BAKED_COMPAT');
  // boards/<id>.js is `BAKED.put(id, compat, {...});` — run it against a stub
  let clue = null;
  const sandbox = { BAKED: { put(mid, compat, r){ if (mid === id) clue = { compat, rec: r }; } } };
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'boards', id + '.js'), 'utf8'), sandbox, { timeout: 2000 });
  if (!clue) die('boards/' + id + '.js did not BAKED.put ' + id);
  if (layout.gw !== row.gw || layout.gh !== row.gh) die('layout dims ' + layout.gw + 'x' + layout.gh + ' != MAPS row ' + row.gw + 'x' + row.gh);
  if (solRec.gw !== row.gw || solRec.gh !== row.gh) die('BAKED_SOL dims disagree with the MAPS row');
  if (clue.rec.gw !== row.gw || clue.rec.gh !== row.gh) die('clue payload dims disagree with the MAPS row');
  if (clue.compat !== solCompat) die('clue payload compat ' + clue.compat + ' != BAKED_COMPAT ' + solCompat + ' (re-bake)');
  return { row, payload: { v: 1, id, img, layout, quotes, sol: { compat: solCompat, rec: solRec }, clue } };
}

const keyFor = (salt, iter) => crypto.pbkdf2Sync(Buffer.from(PIN, 'utf8'), salt, iter, 32, 'sha256');
function seal(payload){
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyFor(salt, ITER), iv);
  c.setAAD(Buffer.from(id, 'utf8'));
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(payload), 'utf8')), c.final(), c.getAuthTag()]);   // WebCrypto wants ct||tag
  return { v: 1, id, iter: ITER, salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64') };
}
function open(rec){
  const ct = Buffer.from(rec.ct, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', keyFor(Buffer.from(rec.salt, 'base64'), rec.iter), Buffer.from(rec.iv, 'base64'));
  d.setAAD(Buffer.from(rec.id, 'utf8'));
  d.setAuthTag(ct.subarray(ct.length - 16));
  return JSON.parse(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString('utf8'));
}
function readShipped(file){
  let got = null;
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { LOCKED: { put(mid, r){ if (mid === id) got = r; } } }, { timeout: 2000 });
  if (!got) die(file + ' did not LOCKED.put ' + id);
  return got;
}

const OUT = path.join(ROOT, 'locked', id + '.js');
const { row, payload } = readPlain(path.resolve(from));
const want = JSON.stringify(payload);

if (flag('check')){
  let got;
  try { got = open(readShipped(OUT)); } catch (e) { die('cannot decrypt ' + path.relative(ROOT, OUT) + ' with LOCK_PIN (' + e.message + ')'); }
  if (JSON.stringify(got) !== want) die(path.relative(ROOT, OUT) + ' decrypts, but does not match ' + from);
  const gen = lib.constNum(lib.toLF(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')), 'GEN_COMPAT');
  for (const part of ['sol', 'clue']) if (got[part].compat !== gen) die(path.relative(ROOT, OUT) + ': its ' + part + ' was baked at GEN_COMPAT ' + got[part].compat + ', the game is at ' + gen + ' — re-bake and re-seal it');
  console.log('✓ ' + path.relative(ROOT, OUT) + ' decrypts with LOCK_PIN and equals the plain-text release in ' + from);
  process.exit(0);
}

const rec = seal(payload);
if (JSON.stringify(open(rec)) !== want) die('round-trip failed');   // never write a file we can't open
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT,
  '// Generated by _lock_map.js — do not edit by hand.\n' +
  '// "' + row.name + '" is a private canvas: its artwork, layout, quotes and baked board\n' +
  '// are sealed here with AES-256-GCM under a key derived (PBKDF2-SHA256, ' + ITER + ' rounds)\n' +
  '// from its access code. The code is not stored anywhere in this repository.\n' +
  'LOCKED.put(' + JSON.stringify(id) + ', ' + JSON.stringify(rec) + ');\n');
console.log('✓ wrote ' + path.relative(ROOT, OUT) + ' (' + fs.statSync(OUT).size + ' bytes; payload ' + want.length + ' bytes plain)');
console.log('  public MAPS row: { id: ' + JSON.stringify(id) + ', name: ' + JSON.stringify(row.name) + ', src: null, seed: ' + row.seed +
            ', gw: ' + row.gw + ', gh: ' + row.gh + ', layout: ' + JSON.stringify(row.layout || id) + ', locked: true },');
