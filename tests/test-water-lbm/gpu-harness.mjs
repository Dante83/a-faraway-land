//gpu-harness.mjs — run a page in headless Chrome and read one JSON result out of it.
//
//No npm dependencies on purpose: the repo has none, and a solver test should not be the
//thing that introduces a node_modules. It speaks raw CDP over Node 22's built-in WebSocket,
//and serves the repo over http so the page can load /src/js/... as ordinary scripts
//(file:// would have to fight CORS for every one of them).
//
//THREE is cached under tests/test-water-lbm/.cache on first run (see fetchThree) so later
//runs work offline.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const THREE_VERSION = '0.173.0';                 //the three A-Frame 1.7.0 bundles
const CACHE = path.join(HERE, '.cache');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
               '.json': 'application/json', '.css': 'text/css' };

export async function fetchThree(){
  //three's build is two modules since r16x: three.module.js imports ./three.core.js.
  const files = ['three.module.js', 'three.core.js'];
  fs.mkdirSync(CACHE, { recursive: true });
  for(const f of files){
    const dst = path.join(CACHE, f);
    if(fs.existsSync(dst) && fs.statSync(dst).size > 0) continue;
    const res = await fetch(`https://unpkg.com/three@${THREE_VERSION}/build/${f}`);
    if(!res.ok) throw new Error(`cannot fetch ${f} (${res.status}); no network and no cache in ${CACHE}`);
    fs.writeFileSync(dst, Buffer.from(await res.arrayBuffer()));
  }
  return path.join(CACHE, files[0]);
}

//Serve the repo over http. `mounts` adds extra roots, e.g. { '/data': '/abs/path' }, so a
//page can read test data that lives outside the checkout (the hero-creek survey folder).
export function serve(mounts = {}){
  const roots = Object.entries(mounts).map(([prefix, dir]) => [prefix.replace(/\/+$/, '') + '/', path.resolve(dir)]);
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    let file = null, base = ROOT;
    for(const [prefix, dir] of roots){
      if(url.startsWith(prefix)){ base = dir; file = path.join(dir, url.slice(prefix.length)); break; }
    }
    if(file === null) file = path.join(ROOT, url.replace(/^\/+/, ''));
    if(!file.startsWith(base) || !fs.existsSync(file) || fs.statSync(file).isDirectory()){
      res.writeHead(404); res.end('no'); return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

//A CDP connection with flat sessions: send(method, params, sessionId) -> result.
class CDP {
  constructor(ws){ this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = []; 
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if(m.id !== undefined){
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        if(p) m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      } else for(const l of this.listeners) l(m);
    });
  }
  send(method, params = {}, sessionId){
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }
  on(fn){ this.listeners.push(fn); }
}

async function waitForWs(port, tries = 120){
  for(let i = 0; i < tries; i++){
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if(r.ok) return (await r.json()).webSocketDebuggerUrl;
    } catch(e){ /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('headless Chrome did not open its debugging port');
}

function chromeBinary(){
  for(const c of ['google-chrome', 'chromium', 'chromium-browser', 'google-chrome-stable']){
    if(spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0) return c;
  }
  return null;
}

//Open `pageUrl` in headless Chrome and evaluate `expr` (an async expression) in it.
//SWIFTSHADER=1 forces the software rasterizer, which is the reference for fp32 behaviour
//when a driver is in question; the default asks for the real GPU.
export async function evaluateInPage(pageUrl, expr, opts = {}){
  const bin = chromeBinary();
  if(!bin) throw new Error('no chrome binary found');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fvgpu-'));
  const port = 9222 + Math.floor(Math.random() * 500);
  const args = [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-dev-shm-usage', '--no-sandbox', '--mute-audio',
    '--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu-rasterization',
    'about:blank'
  ];
  if(process.env.SWIFTSHADER === '1') args.splice(args.length - 1, 0, '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader');
  else args.splice(args.length - 1, 0, '--use-gl=angle', '--use-angle=' + (process.env.ANGLE || 'vulkan'));
  const chrome = spawn(bin, args, { stdio: 'ignore' });
  const logs = [];
  try {
    const wsUrl = await waitForWs(port);
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const cdp = new CDP(ws);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    cdp.on(m => {
      if(m.method === 'Runtime.consoleAPICalled') logs.push(m.params.args.map(a => a.value !== undefined ? a.value : a.description).join(' '));
      if(m.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.navigate', { url: pageUrl }, sessionId);
    await new Promise(r => {
      const off = m => { if(m.method === 'Page.loadEventFired' && m.sessionId === sessionId) r(); };
      cdp.on(off);
    });
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      expression: expr, awaitPromise: true, returnByValue: true, timeout: opts.timeout || 600000
    }, sessionId);
    if(exceptionDetails) throw new Error((exceptionDetails.exception?.description || exceptionDetails.text) + '\n' + logs.join('\n'));
    ws.close();
    return { value: result.value, logs };
  } finally {
    chrome.kill();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch(e){}
  }
}
