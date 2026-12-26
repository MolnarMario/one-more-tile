#!/usr/bin/env node
/* ============================================================================
 * _check_tools.js — do the dev tools still do their job?
 *
 *   node _check_tools.js            both halves
 *   node _check_tools.js pages      the generated inspector and editor
 *   node _check_tools.js bake       folding and sealing, on a synthetic release
 *
 * pages: builds both pages somewhere temporary, opens them in a throwaway browser,
 *   compares every open map's region ids and plot positions with the game's own, and
 *   takes a map through the editor: draw, quote, merge, undo, export.
 * bake: copies index.html to a temporary folder with GEN_COMPAT raised, folds
 *   payloads made from the shipped boards, and tries everything that must be refused,
 *   above all a private map reaching the public tables. The access code is made up.
 *
 * Nothing in the repository is changed.
 * ==========================================================================*/
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('./_map_lib.js');

const ROOT = __dirname;
const TMP = path.join(ROOT, '.scratch', 'tools-' + process.pid);
let fails = 0;
const check = (good, what) => { if (!good) fails++; console.log((good ? 'ok    ' : 'FAIL  ') + what); };
const run = (script, args, env) => { const r = spawnSync(process.execPath, [path.join(ROOT, script)].concat(args), { cwd: ROOT, encoding: 'utf8', env: Object.assign({}, process.env, env) }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };

async function pages(){
  const { launch, findChrome } = require('./_browser.js');
  for (const s of ['_build_inspector.js', '_build_editor.js']) { const r = run(s, [TMP]); check(r.ok, s + (r.ok ? '' : ': ' + r.out)); if (!r.ok) return; }
  const server = await require('./_dev_server.js').start({}), b = await launch({ chrome: findChrome(), timeoutMs: 120000 });
  try {
    const open = async (url, ready) => { const p = await b.page({ context: await b.context() }); await p.goto(url); try { await p.until(ready, 60000, url); } catch (e) { throw new Error(e.message + '; page: ' + (p.exceptions.join(' | ') || await p.ev('document.body.innerText.slice(0, 300)'))); } return p; };
    const at = require('url').pathToFileURL(TMP).href;   // from disk, the way they are used
    const [game, insp, edit] = await Promise.all([open(server.url + '/index.html', "typeof openBoard === 'function'"), open(at + '/region-map.html', "typeof INSPECTED !== 'undefined' && INSPECTED.done"), open(at + '/region-editor.html', "typeof exportMapDef === 'function'")]);
    const drawn = await insp.ev('INSPECTED.slice()');
    check(insp.exceptions.length === 0, 'the inspector opens' + (insp.exceptions[0] ? ': ' + insp.exceptions[0] : ''));
    const rows = await game.ev('MAPS.map(m => ({ id: m.id, locked: !!m.locked }))');
    check(drawn.length === rows.length, 'the inspector lists all ' + rows.length + ' maps (' + drawn.length + ')');
    for (const { id, locked } of rows) {
      const d = drawn.find(x => x.id === id) || {};
      if (locked) { check(/private/.test(d.note), id + ': shown as private'); continue; }
      const g = await game.ev(`(async () => { const im = await mapImage(${JSON.stringify(id)}); currentMap = ${JSON.stringify(id)}; SEED = mapDef().seed; dimsForImage(im, mapDef()); sampleImage(im); buildLayout();
        return { id: currentMap, gw: GW, gh: GH, regions: Array.from(regionOf.subarray(0, N)).join(), zones: ZONES.map(z => [z.x, z.y, z.n, z.attached].join()), picross: PICROSS.map(p => [p.x, p.y, p.n, p.attached].join()) }; })()`);
      const off = Object.keys(g).filter(k => JSON.stringify(g[k]) !== JSON.stringify(d[k]));
      check(!off.length, id + ': same regions and plots as the game' + (off.length ? ' — differs in ' + off.join(', ') + (d.note ? ' (' + d.note + ')' : '') : ''));
    }
    // the editor, on zenitsu's picture
    const r = await edit.ev(`(async () => {
      loadImageSrc(MAPS.find(m => m.id === 'zenitsu').src); for (let k = 0; k < 100 && !ED.haveImage; k++) await new Promise(r => setTimeout(r, 50));
      const line = (x, val) => { ED.curStroke = []; connectVerts([x, 0], [x, GH], val); pushUndo(ED.curStroke); ED.curStroke = null; detect(); render(); };
      const out = {}, at = x => { for (let y = 0; y < GH; y++) if (ED.label[y * GW + x] >= 0) return ED.label[y * GW + x]; };
      line(GW >> 1, 1); const L = at(2), R = at(GW - 3); out.split = L !== R;
      ED.quotes[L] = 'left text'; ED.quotes[R] = 'right text'; rebuildPanel();
      line(GW >> 1, 0); const M = at(2); out.merged = M === at(GW - 3); out.one = Object.values(ED.quotes).join();
      undo(); out.back = [ED.quotes[at(2)], ED.quotes[at(GW - 3)]]; out.shown = [...document.querySelectorAll('.rrow input')].map(i => i.value).filter(Boolean).length;
      line(GW >> 1, 0); ED.quotes[at(2)] = 'typed since'; undo(); out.typed = [ED.quotes[at(2)], ED.quotes[at(GW - 3)]].sort();
      line(GW >> 2, 1); const q = JSON.stringify(ED.quotes); undo(); out.again = q.includes('typed since');
      $('mapName').value = 'Tool Check'; exportMapDef(); out.def = $('exportArea').value; out.label = Array.from(ED.label).join(); out.gw = GW; out.gh = GH; return out; })()`);
    check(edit.exceptions.length === 0, 'the editor opens' + (edit.exceptions[0] ? ': ' + edit.exceptions[0] : ''));
    check(r.split && r.merged, 'editor: a border splits a region, erasing it merges them');
    check(r.back.join() === 'left text,right text' && r.shown === 2, 'editor: undoing a merge brings back both quotes (merged: "' + r.one + '", back: ' + r.back.join(' / ') + ')');
    check(r.typed.includes('typed since') && r.typed.length === 2 && r.typed.every(Boolean), 'editor: text typed after a merge survives the undo (' + r.typed.join(' / ') + ')');
    const def = JSON.parse(r.def), lay = lib.checkLayout({ gw: def.gw, gh: def.gh, regPix: def.regPix, regionRLE: def.regionRLE, zones: def.zones, picross: def.picross }, def.gw, def.gh);
    check(def.id === 'tool-check' && !lay.errors.length && Array.from(lay.regionOf).join() === r.label, 'editor: the export reads back as the same partition' + (lay.errors.length ? ': ' + lay.errors.join('; ') : ''));
  } finally { await b.close(); await server.close(); }
}

function bake(){
  const html = lib.toLF(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')), L = html.split('\n');
  const rows = lib.mapsRows(L).rows, open = rows.filter(r => !r.locked), shut = rows.filter(r => r.locked).map(r => r.id);
  const tiers = lib.constStrArray(html, 'DIFF_ORDER'), GEN = lib.constNum(html, 'GEN_COMPAT') + 1;
  const one = (table, id) => { const b = lib.findBlock(L, table), k = b && lib.recordLines(L, b, id)[0]; return k === undefined ? null : lib.recordJSON(L[k]); };
  const payload = (r, over) => {
    let clue; new Function('BAKED', fs.readFileSync(path.join(ROOT, 'boards', r.id + '.js'), 'utf8'))({ put: (id, c, rec) => { clue = rec.clue; } });
    const s = one('BAKED_SOL', r.id), lay = one('BAKED_LAYOUT', r.id);
    return Object.assign({ id: r.id, compat: GEN, seed: r.seed, gw: s.gw, gh: s.gh, cells: s.gw * s.gh, sol: s.b, clue, audit: tiers.map(tier => ({ tier, locked: 0, unsolved: 0, picrossUnsolved: 0, roundTrip: true, clueMatchesSol: true })) },
      lay ? { regPix: lay.regPix, regionRLE: lay.regionRLE, zones: lay.zones, picross: lay.picross } : {}, over);
  };
  const src = path.join(TMP, 'bake'), put = (id, p) => fs.writeFileSync(path.join(src, id + '.bake.json'), JSON.stringify(p));
  const page = path.join(TMP, 'index.html'), read = () => fs.readFileSync(page, 'utf8');
  fs.mkdirSync(src, { recursive: true });
  const start = html.replace(/^const GEN_COMPAT = \d+;/m, 'const GEN_COMPAT = ' + GEN + ';');
  fs.writeFileSync(page, start);
  const fold = (...more) => run('_bake_boards.js', [src, '--root', TMP].concat(more));
  const refused = (r, why, what) => check(!r.ok && why.test(r.out) && read() === start && !fs.existsSync(path.join(TMP, 'boards')), what + (r.ok ? ' (it went through)' : why.test(r.out) ? '' : ': ' + r.out));
  if (!shut.length) { check(false, 'no private map in MAPS to test with'); return; }

  for (const r of open.slice(1)) put(r.id, payload(r));
  refused(fold(), new RegExp('missing: ' + open[0].id), 'a compat bump without ' + open[0].id + ' is refused');
  put(open[0].id, payload(open[0]));
  put(shut[0], payload(open[0], { id: shut[0], seed: rows.find(r => r.locked).seed }));
  refused(fold(), /is private/, 'a private payload among the public ones is refused');
  refused(fold('--maps', shut[0]), /is private/, 'and so is asking for it by name');
  fs.unlinkSync(path.join(src, shut[0] + '.bake.json'));
  const good = fold(); check(good.ok, 'all ' + open.length + ' public maps fold' + (good.ok ? '' : ': ' + good.out));
  const now = read(), nl = now.split('\n');
  check(lib.constNum(now, 'BAKED_COMPAT') === GEN, 'the stamp moved to ' + GEN);
  const keys = t => { const b = lib.findBlock(nl, t); return rows.filter(r => lib.recordLines(nl, b, r.id).length).map(r => r.id); };
  check(keys('BAKED_SOL').length === open.length && shut.every(id => !keys('BAKED_SOL').concat(keys('BAKED_LAYOUT')).includes(id)), 'the public tables hold every public map and no private one');
  check(fs.readdirSync(path.join(TMP, 'boards')).sort().join() === open.map(r => r.id + '.js').sort().join(), 'and so does boards/');
  check(shut.every(id => good.out.includes(id)), 'the fold says which private maps still need sealing');
  // sealing, with a made-up code and zenitsu standing in for the private map
  const env = { LOCK_PIN: 'synthetic-code' }, seal = (...a) => run('_lock_map.js', ['zenitsu', '--from', TMP, '--root', TMP].concat(a), env);
  const s1 = seal(), s2 = seal('--check'); check(s1.ok && s2.ok, 'a map seals, and the sealed copy checks out' + (s1.ok && s2.ok ? '' : ': ' + s1.out + s2.out));
  const sealed = fs.readFileSync(path.join(TMP, 'locked', 'zenitsu.js'), 'utf8'); check(!sealed.includes(one('BAKED_SOL', 'zenitsu').b.slice(0, 40)) && !sealed.includes('data:image'), 'nothing in it is readable');
  fs.writeFileSync(page, now.replace(/^const GEN_COMPAT = \d+;/m, 'const GEN_COMPAT = ' + (GEN + 1) + ';'));
  const s3 = seal('--check'); check(!s3.ok && /GEN_COMPAT/.test(s3.out), 'a sealed map from an older generation version is reported');
}

(async () => {
  const what = process.argv[2];
  fs.mkdirSync(TMP, { recursive: true });
  try {
    if (!what || what === 'bake') bake();
    if (!what || what === 'pages') await pages();
  } finally { fs.rmSync(TMP, { recursive: true, force: true }); }
  console.log('\nTOOLS ' + (fails ? 'FAIL — ' + fails + ' problem(s)' : 'PASS'));
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('! ' + (e && e.stack || e)); process.exit(1); });
