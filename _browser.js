/* ============================================================================
 * _browser.js — a throwaway headless Chrome, driven over the DevTools protocol.
 * Used by _headless.js and _journeys.js. No npm dependencies.
 *
 *   const b = await launch({ timeoutMs });
 *   const p = await b.page({ context: await b.context() });   // own storage
 *   await p.goto(url); await p.ev('1 + 1'); await b.close();
 *
 * Every launch gets a new temporary profile, removed again by close(). It never
 * attaches to a browser that is already running and never sees a real profile.
 * ==========================================================================*/
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wait = ms => new Promise(r => setTimeout(r, ms));

function findChrome(explicit){
  const c = [explicit, process.env.CHROME_PATH].filter(Boolean);
  const pf = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  for (const base of pf) c.push(path.join(base, 'Google/Chrome/Application/chrome.exe'), path.join(base, 'Microsoft/Edge/Application/msedge.exe'));
  c.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  for (const p of c) if (p && fs.existsSync(p)) return p;
  throw new Error('no Chrome/Edge found — pass --chrome <path/to/chrome.exe> or set CHROME_PATH');
}

async function launch(o){
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'omt-headless-'));
  const win = process.platform === 'win32';
  const ch = spawn(o.chrome || findChrome(), ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + prof,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--mute-audio', '--window-size=' + (o.size || '1280,800'), 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: !win });   // own process group off Windows
  ch.stderr.on('data', () => {});          // drain, or a chatty Chrome can block on a full pipe
  const exited = new Promise(r => ch.once('exit', r));
  const t0 = Date.now(), deadline = t0 + o.timeoutMs;
  const left = () => Math.max(0, deadline - Date.now());
  let ws, id = 0;
  const pend = new Map(), pages = new Map();
  // Kill exactly the tree we launched (taskkill /T on Windows, the process group
  // elsewhere) and remove the throwaway profile. Windows can hold the files of a
  // killed browser for half a minute, so if it is still busy a small detached
  // process takes over the removal of that one folder and nobody waits for it.
  // It is asked to quit first, and killed only if it does not: killed browsers can stay
  // behind on Windows as half-dead processes that keep their memory for many minutes.
  // One that has hung up on us is on its way out; Windows may need half a minute more.
  const close = async () => {
    let leaving = false;
    if (ws && ws.readyState === 1 && ch.exitCode === null) {
      const hungUp = new Promise(r => ws.addEventListener('close', () => r(true)));
      try { ws.send(JSON.stringify({ id: ++id, method: 'Browser.close' })); leaving = !!(await Promise.race([hungUp, wait(5000)])); } catch (e) {}
    }
    try { if (ws) ws.close(); } catch (e) {}
    for (const p of pend.values()) p.rej(new Error('browser closed'));
    if (!leaving && ch.exitCode === null && ch.signalCode === null){
      if (win){ try { execFileSync('taskkill', ['/pid', String(ch.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {} }
      else { try { process.kill(-ch.pid, 'SIGKILL'); } catch (e) { try { ch.kill('SIGKILL'); } catch (e2) {} } }
      await Promise.race([exited, wait(1500)]);
    }
    ch.stderr.destroy(); ch.unref();
    try { fs.rmSync(prof, { recursive: true, force: true }); }
    catch (e) {
      spawn(process.execPath, ['-e', "const fs=require('fs');let n=0;(function f(){try{fs.rmSync(process.argv[1],{recursive:true,force:true})}catch(e){if(++n<180)setTimeout(f,1000)}})()", prof],
        { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  };
  try {
    let at;
    while (!at){
      if (ch.exitCode !== null) throw new Error('Chrome exited early (code ' + ch.exitCode + ')');
      if (Date.now() - t0 > 30000) throw new Error('Chrome never opened its DevTools port (30s)');
      try { const [port, p] = fs.readFileSync(path.join(prof, 'DevToolsActivePort'), 'utf8').split('\n'); if (p) at = 'ws://127.0.0.1:' + port.trim() + p.trim(); } catch (e) {}
      if (!at) await wait(100);
    }
    ws = new WebSocket(at);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('DevTools socket did not open (30s)')), 30000);
      ws.onopen = () => { clearTimeout(timer); res(); };
      ws.onerror = () => { clearTimeout(timer); rej(new Error('DevTools socket failed')); };
    });
  } catch (e) { await close(); throw e; }
  ws.onclose = () => { for (const p of pend.values()) p.rej(new Error('DevTools socket closed')); };
  // Every DevTools call is bounded by the run's overall deadline. Not by a
  // short per-call one: a bake runs a map's tiers synchronously, so an
  // evaluate can legitimately wait many minutes for the page to yield.
  const send = (method, params, sessionId) => new Promise((res, rej) => {
    const i = ++id;
    const timer = setTimeout(() => { pend.delete(i); rej(new Error('timed out after ' + Math.round(o.timeoutMs / 1000) + ' s (' + method + ')')); }, left());
    pend.set(i, { sessionId, res: v => { clearTimeout(timer); res(v); }, rej: e => { clearTimeout(timer); rej(e); } });
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)){ const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); return; }
    if (m.method === 'Target.detachedFromTarget'){
      for (const [i, p] of pend) if (p.sessionId === m.params.sessionId){ pend.delete(i); p.rej(new Error('page closed')); }
      return;
    }
    const pg = pages.get(m.sessionId);
    if (pg) pg._event(m);
  };
  return {
    send, close, left,
    alive: () => ch.exitCode === null && ch.signalCode === null,
    // a separate set of cookies, localStorage and IndexedDB: another person's browser
    async context(){ return (await send('Target.createBrowserContext', { disposeOnDetach: false })).browserContextId; },
    async dropContext(browserContextId){ await send('Target.disposeBrowserContext', { browserContextId }); },
    async page(po){
      const q = po || {};
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId: q.context, newWindow: true, width: o.size ? +o.size.split(',')[0] : 1280, height: o.size ? +o.size.split(',')[1] : 800 });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const page = {
        exceptions: [], consoleErrors: [], onConsole: q.onConsole, onBinding: null,
        send: (method, params) => send(method, params, sessionId),
        _event(m){
          if (m.method === 'Runtime.consoleAPICalled'){
            const text = m.params.args.map(a => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ');
            if (m.params.type === 'error') page.consoleErrors.push(text.slice(0, 300));
            if (page.onConsole) page.onConsole(m.params.type, text);
          } else if (m.method === 'Runtime.exceptionThrown'){
            const d = m.params.exceptionDetails;
            page.exceptions.push(((d.exception && d.exception.description) || d.text || 'exception').split('\n').slice(0, 3).join(' ').slice(0, 400));
          } else if (m.method === 'Runtime.bindingCalled'){ if (page.onBinding) page.onBinding(m.params.payload); }
        },
        async ev(expression){
          const r = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
          return r.result.value;
        },
        async goto(url){ await page.send('Page.navigate', { url }); },
        // poll until `expr` is truthy; survives a navigation in between
        async until(expr, ms, what){
          const t = Date.now();
          for (;;){
            let v = null;
            try { v = await page.ev(expr); } catch (e) { if (!/Execution context|Cannot find context|navigat|not defined/i.test(e.message)) throw e; }
            if (v) return v;
            if (Date.now() - t > (ms || 15000)) throw new Error('waited ' + Math.round((Date.now() - t) / 1000) + ' s for ' + (what || expr));
            await wait(40);
          }
        },
        async close(){ pages.delete(sessionId); await send('Target.closeTarget', { targetId }); },
      };
      pages.set(sessionId, page);
      await page.send('Runtime.enable'); await page.send('Page.enable');
      return page;
    },
  };
}
module.exports = { launch, findChrome, wait };
