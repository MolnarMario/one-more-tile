// Assembles index.html from the parts that live under src/.
//
// index.html stays the one file players open: it runs from disk with no build step,
// and everything in it is edited in place, except the four sections between
//   /* SRC:<name> BEGIN */ … /* SRC:<name> END */
// which are copies of src/<name>.js. Edit those under src/, then run this.
//
//   node _build_game.js           copy src/*.js into index.html
//   node _build_game.js --check   exit 1 if index.html is not up to date
'use strict';
const fs = require('fs'), path = require('path');
const HTML = path.join(__dirname, 'index.html');
const PARTS = ['saves', 'versus', 'boards', 'session'];
const lf = s => s.replace(/\r\n/g, '\n');

const raw = fs.readFileSync(HTML, 'utf8');
const eol = raw.includes('\r\n') ? '\r\n' : '\n';
let html = lf(raw);
const stale = [];
for (const name of PARTS) {
  const a = '/* SRC:' + name + ' BEGIN */\n', b = '/* SRC:' + name + ' END */';
  const i = html.indexOf(a), j = html.indexOf(b);
  if (i < 0 || j < i || html.indexOf(a, i + 1) >= 0 || html.indexOf(b, j + 1) >= 0) { console.error('index.html: the ' + name + ' markers are missing or repeated'); process.exit(1); }
  const src = lf(fs.readFileSync(path.join(__dirname, 'src', name + '.js'), 'utf8')).replace(/\n*$/, '\n');
  if (/<\/script|\/\* SRC:/i.test(src)) { console.error('src/' + name + '.js contains a marker or a closing script tag'); process.exit(1); }
  if (html.slice(i + a.length, j) !== src) stale.push(name);
  html = html.slice(0, i + a.length) + src + html.slice(j);
}
if (process.argv.includes('--check')) {
  if (stale.length) { console.error('index.html is out of date with src/: ' + stale.join(', ') + '. Run node _build_game.js'); process.exit(1); }
  console.log('index.html matches src/');
} else {
  if (stale.length) fs.writeFileSync(HTML, html.replace(/\n/g, eol));
  console.log(stale.length ? 'updated: ' + stale.join(', ') : 'nothing to do');
}
