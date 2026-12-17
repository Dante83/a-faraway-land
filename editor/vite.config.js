import { defineConfig } from 'vite';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { optimizeAsset, ffmpegVersion } from './optimize-dist.mjs';
import * as ktx2 from './scripts/bake-ktx2.mjs';
import * as assetCrypto from './scripts/asset-crypto.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

//Where WORLDS live — outside the repo, so a project is a document you own rather than
//a directory in someone's source tree. Env-overridable so this is not pinned to one
//developer's home directory (tests and other machines set ALAND_PROJECTS_ROOT).
//
//A project is <projectsRoot>/<name>/, holding <name>.aland plus map.json, the sidecar
//manifests and the tile pyramids. The folder IS the container; the .aland file inside
//it is the handle you open.
const projectsRoot = process.env.ALAND_PROJECTS_ROOT
  ? path.resolve(process.env.ALAND_PROJECTS_ROOT)
  : path.resolve(os.homedir(), 'Documents/webland/a-faraway-project');

//The two write roots the editor may target, by name. The client sends a root NAME, never
//a filesystem path, so no request can widen where a write may land. The repo root is
//further fenced to REPO_WRITABLE: the only thing the editor writes into the checkout is
//a viewport snapshot, and an unfenced repo root would let a write land on source the dev
//server then executes (vite.config.js itself).
const WRITE_ROOTS = { repo: projectRoot, projects: projectsRoot };
const REPO_WRITABLE = ['snapshots'];

//What a world is made of: JSON manifests, PNG tile pyramids and textures, raw Float32
//grids, imported meshes and audio. Anything else falls back to octet-stream.
const PROJECT_MIME = {
  '.json': 'application/json',
  '.aland': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.bin': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.js': 'text/javascript'
};

//Resolve `rel` under `root`, refusing anything that escapes. Both halves matter:
//startsWith('..') catches traversal, isAbsolute catches a rel that resolves to another
//volume/absolute path. (The echo-engine mount below historically checked only the first.)
function resolveWithin(root, rel) {
  const target = path.resolve(root, rel);
  const back = path.relative(root, target);
  if (back.startsWith('..') || path.isAbsolute(back)) return null;
  return target;
}

//Projects that live OUTSIDE the projects root (created in a chosen folder, or imported).
//A project id stays a bare name everywhere — ?project=, write paths, /projects/<id>/… —
//and this registry maps an id to the folder that really holds it. An id with no entry is
//<projectsRoot>/<id>, exactly as before, so nothing existing changes. The registry sits
//inside the projects root so ALAND_PROJECTS_ROOT moves it along with the worlds.
const registryFile = path.join(projectsRoot, '.aland-registry.json');
async function readRegistry() {
  try {
    const doc = JSON.parse(await fs.readFile(registryFile, 'utf8'));
    return (doc && typeof doc.projects === 'object' && doc.projects) || {};
  } catch (e) { return {}; }
}
async function writeRegistry(projects) {
  await fs.mkdir(projectsRoot, {recursive: true});
  await fs.writeFile(registryFile, JSON.stringify({projects}, null, 2));
}
async function projectDir(id) {
  const reg = await readRegistry();
  return Object.prototype.hasOwnProperty.call(reg, id) ? reg[id] : path.join(projectsRoot, id);
}
//Resolve '<id>/rest/of/path' to a file on disk, honouring the registry. Same traversal
//guard as everywhere: the id is one segment and the remainder may not escape its folder.
async function resolveProjectFile(rel) {
  const parts = String(rel).replace(/^\/+/, '').split('/');
  const id = parts.shift();
  if (!id || id === '.' || id === '..' || id.startsWith('.')) return null;
  const base = await projectDir(id);
  return parts.length ? resolveWithin(base, parts.join('/')) : base;
}
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

//Resolve a write request (root NAME + relative path) to a file on disk, or say why not.
//One function for write-file and write-raw so the two can never disagree about where a
//write may land. Returns {target, rel} or {status, error}.
async function resolveWrite(rootName, rel) {
  if (!Object.prototype.hasOwnProperty.call(WRITE_ROOTS, rootName)) {
    return {status: 400, error: 'unknown or missing root ' + JSON.stringify(rootName) +
      '; expected one of ' + Object.keys(WRITE_ROOTS).join(', ')};
  }
  if (typeof rel !== 'string' || !rel) return {status: 400, error: 'expected a relative path'};
  if (path.isAbsolute(rel)) return {status: 403, error: 'absolute paths are not accepted; send a path relative to the chosen root'};
  if (rootName === 'projects') {
    const target = await resolveProjectFile(rel);
    return target ? {target, rel} : {status: 403, error: 'path traversal blocked'};
  }
  const target = resolveWithin(WRITE_ROOTS.repo, rel);
  if (!target) return {status: 403, error: 'path traversal blocked'};
  const inside = path.relative(WRITE_ROOTS.repo, target);
  if (!REPO_WRITABLE.some((dir) => inside.startsWith(dir + path.sep))) {
    return {status: 403, error: 'the repo root only accepts writes under ' + REPO_WRITABLE.join(', ') + '/'};
  }
  return {target, rel: inside};
}

//The dev server is the editor's backend, and it listens on a port any web page in the
//same browser can reach. Vite's Host check (allowedHosts) already stops DNS rebinding;
//this stops CROSS-ORIGIN requests: a page elsewhere POSTing text/plain to write-file
//(a CORS "simple request" — no preflight, so CORS alone never blocks it). Browsers send
//Origin on every POST and Sec-Fetch-Site on every request, so a request carrying
//neither is not from a browser page (node tests, curl) and passes.
function isCrossOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host !== req.headers.host; } catch (e) { return true; }
}

//System memory snapshot for /editor-api/sys-mem. RAM from /proc/meminfo; the browser's
//processes from /proc/<pid>/status (RssAnon + RssShmem; shmem is counted once overall,
//since content and parent processes map the same WebGL upload buffers); VRAM from
//nvidia-smi, cached for 1.5 s (it costs ~50 ms). Linux only; every field may be null.
const BROWSER_PROC_RE = /^(firefox|firefox-bin|Isolated Web Co|Isolated Servic|Web Content|WebExtensions|GPU Process|RDD Process|Utility Process|Socket Process|chrome|chromium)$/;
let _vramCache = {t: 0, v: null};
async function sysMem() {
  const out = {ramTotalMB: null, ramAvailMB: null, swapFreeMB: null, browser: null, vram: null};
  try {
    const mi = await fs.readFile('/proc/meminfo', 'utf8');
    const kb = (k) => { const m = mi.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm')); return m ? Math.round(+m[1] / 1024) : null; };
    out.ramTotalMB = kb('MemTotal'); out.ramAvailMB = kb('MemAvailable'); out.swapFreeMB = kb('SwapFree');
  } catch { /* not linux */ }
  try {
    const procs = [];
    for (const pid of await fs.readdir('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let st;
      try { st = await fs.readFile('/proc/' + pid + '/status', 'utf8'); } catch { continue; }
      const name = (st.match(/^Name:\s+(.*)$/m) || [])[1] || '';
      if (!BROWSER_PROC_RE.test(name)) continue;
      const f = (k) => { const m = st.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm')); return m ? Math.round(+m[1] / 1024) : 0; };
      procs.push({pid: +pid, name, anonMB: f('RssAnon'), shmemMB: f('RssShmem')});
    }
    if (procs.length) {
      procs.sort((a, b) => b.anonMB - a.anonMB);
      const anon = procs.reduce((s, p) => s + p.anonMB, 0);
      const shmem = Math.max(...procs.map((p) => p.shmemMB));
      out.browser = {anonMB: anon, shmemMB: shmem, totalMB: anon + shmem, top: procs.slice(0, 4)};
    }
  } catch { /* no /proc */ }
  if (Date.now() - _vramCache.t > 1500) {
    _vramCache = {t: Date.now(), v: _vramCache.v};
    try {
      const {execFile} = await import('node:child_process');
      const txt = await new Promise((ok, no) => execFile('nvidia-smi',
        ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'], {timeout: 2000},
        (e, so) => e ? no(e) : ok(so)));
      const [used, total] = txt.trim().split('\n')[0].split(',').map((s) => +s.trim());
      _vramCache.v = (used >= 0 && total > 0) ? {usedMB: used, totalMB: total} : null;
    } catch { _vramCache.v = null; }
  }
  out.vram = _vramCache.v;
  return out;
}

function sameOriginGuard(req, res, next) {
  if (!isCrossOrigin(req)) return next();
  res.statusCode = 403;
  res.end('cross-origin request refused');
}

//Is this an address the stream proxy must never fetch? Every special-purpose range (IANA
//special-purpose registries): the dev server's own network, not "a radio station".
const BLOCKED_NETS = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) BLOCKED_NETS.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
]) BLOCKED_NETS.addSubnet(a, p, 'ipv6');
function isPrivateAddress(ip) {
  const v6 = String(ip).toLowerCase();
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]);
  if (net.isIPv4(ip)) return BLOCKED_NETS.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return BLOCKED_NETS.check(ip, 'ipv6');
  return true;
}

//Serve the entire repo root so editor/index.html can <script>-include
///dist/a-land.v0.1.0.js and the runtime sources by absolute path. Worlds themselves
//are NOT here — they live under the projects root and are served read-only at
///projects/* by projectsPlugin below. Same files the hello-world example uses; the
//editor dogfoods the runtime instead of running a separate three.js viewport.
//
//appType: 'mpa' lets Vite serve any index.html it finds in subdirectories
//(/editor/index.html resolves naturally without /editor/ rewrite tricks).

//Tiny editor-API plugin. The editor POSTs base64 PNGs here; the dev server
//writes them under the project root using Node fs. This is the cross-browser
//replacement for the File System Access API (which Firefox doesn't ship).
//Same shape we'll port to Electron IPC in Phase F.
//
//Security:
//  · Every request to /editor-api/* and /stream-proxy must be same-origin (sameOriginGuard,
//    registered first so it runs ahead of every handler, including the stream proxy's).
//  · Every write names one of two roots (WRITE_ROOTS) explicitly — there is no default —
//    and is traversal-guarded by resolveWrite; the repo root is fenced to REPO_WRITABLE.
//    The client never supplies a filesystem path.
//  · The stream proxy refuses private/loopback targets.
//Bound to the dev server only — there's no exposure when the editor is later bundled into
//an Electron app (Vite isn't running there).
function editorApiPlugin() {
  return {
    name: 'a-land-editor-api',
    configureServer(server) {
      server.middlewares.use('/editor-api', sameOriginGuard);
      server.middlewares.use('/stream-proxy', sameOriginGuard);

      server.middlewares.use('/editor-api/write-file', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof body.path !== 'string' || typeof body.base64 !== 'string') {
            res.statusCode = 400;
            res.end('expected { path, base64 }');
            return;
          }
          //Which root this write is relative to. Required: an unknown or missing name is
          //refused rather than defaulted — a write silently landing in the repo instead of
          //the project is the sort of bug you find weeks later via git status.
          const w = await resolveWrite(body.root, body.path);
          if (!w.target) {
            res.statusCode = w.status;
            res.end(w.error);
            return;
          }
          const {target, rel} = w;
          await fs.mkdir(path.dirname(target), {recursive: true});
          await fs.writeFile(target, Buffer.from(body.base64, 'base64'));
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, path: rel}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //The same write, with the bytes as the RAW body and path/root in the query string.
      //write-file's base64-in-JSON triples a file in browser memory (data URL, slice, the
      //stringified body) and a big imported model — a 3D ship — overflows Firefox's string
      //limit ("allocation size overflow") before a byte leaves the tab. Streamed to disk
      //here, so the server never holds it whole either. Same roots, same traversal guard.
      server.middlewares.use('/editor-api/write-raw', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const q = new URL(req.url, 'http://x').searchParams;
          const w = await resolveWrite(q.get('root'), q.get('path'));
          if (!w.target) {
            res.statusCode = w.status;
            res.end(w.error);
            return;
          }
          const {target, rel} = w;
          await fs.mkdir(path.dirname(target), {recursive: true});
          //Write to a temp name and rename, so an interrupted upload never leaves a
          //truncated GLB under the real name for the next load to choke on.
          const tmp = target + '.part';
          const fh = await fs.open(tmp, 'w');
          try { for await (const c of req) await fh.write(c); }
          finally { await fh.close(); }
          await fs.rename(tmp, target);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, path: rel}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Compile Land's size pass: write ONE asset into dist/ re-encoded (lossless audio → Opus,
      //GLB textures → resized WebP). The project's own file is only read. See optimize-dist.mjs.
      server.middlewares.use('/editor-api/optimize-asset', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!PROJECT_ID_RE.test(String(body.project)) || (body.kind !== 'sound' && body.kind !== 'glb' && body.kind !== 'texture')) {
            res.statusCode = 400; res.end('expected { project, kind: sound|glb|texture, src, dest }'); return;
          }
          const base = await projectDir(body.project);
          const src = resolveWithin(base, String(body.src));
          const dist = path.join(base, 'dist');
          const dest = resolveWithin(dist, String(body.dest));
          if (!src || !dest || src.startsWith(dist + path.sep)) { res.statusCode = 403; res.end('path traversal blocked'); return; }
          const out = await optimizeAsset({kind: body.kind, src, dest, cacheDir: path.join(base, '.dist-cache'), opts: body.opts});
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(Object.assign({ok: true}, out)));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Compile Land's "Encrypt object files" pass (scripts/asset-crypto.mjs): encrypt the named
      //dist/objects/ files in place with per-asset keys derived from the project's key.
      //  POST {project, key: <base64 32 bytes>, files: ['objects/<id>/lod0.glb', ...]}
      //    → {ok, keys: {<keyId>: base64}, files: {rel: {hash, bytesIn, bytesOut, gzip}}, skipped: [rel]}
      //Only files under the project's dist/objects/ are touched, and only ones whose key id the
      //path names (keyIdFor). The key comes from the .aland; this server never stores it.
      server.middlewares.use('/editor-api/encrypt-dist', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!PROJECT_ID_RE.test(String(body.project)) || typeof body.key !== 'string' || !Array.isArray(body.files)) {
            res.statusCode = 400; res.end('expected { project, key, files: [] }'); return;
          }
          const base = await projectDir(body.project);
          const objectsDir = path.join(base, 'dist', 'objects');
          const files = [], keys = {};
          for (const rel of body.files) {
            const id = assetCrypto.keyIdFor(rel);
            const abs = id ? resolveWithin(path.join(base, 'dist'), String(rel)) : null;
            if (!abs || !abs.startsWith(objectsDir + path.sep)) { res.statusCode = 403; res.end('not an object file: ' + rel); return; }
            files.push({abs, rel: String(rel), id});
            if (!keys[id]) keys[id] = assetCrypto.deriveKey(body.key, id).toString('base64');
          }
          const out = await assetCrypto.encryptFiles(body.key, files);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(Object.assign({ok: true, keys}, out)));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Compile Land's GPU-texture pass (scripts/bake-ktx2.mjs): the terrain's albedo/normal/ORM as
      //KTX2 UASTC arrays. The browser rasterizes every layer (MaterialLibrary._rasterizeLayer, the
      //runtime's own code) and posts them here raw; the bake runs whichever encoder is installed.
      //  POST ktx2-probe                 → {tools: ['basisu 1.16.4', ...], ffmpeg: '6.1' | null}  ([] = ship PNGs)
      //  POST ktx2-layer?project&job&map&layer&w&h   raw RGBA body → {ok, sha}
      //  POST ktx2-bake {project, job, layers, w, h, dest, settings} → {id}   (runs in the background:
      //       30 layers x 3 maps at 2048² is minutes of encoding, longer than a request should hang)
      //  GET  ktx2-status?id             → {state: running|done|error, step, result|error}
      //Layers live in <project>/.dist-cache/ktx2-src/<job>/ until the bake ends; encoded arrays are
      //cached in .dist-cache/ktx2/ by input hash. Output only ever lands under the project's dist/.
      const KTX2_JOB_RE = /^[a-z0-9]{1,32}$/;
      const ktx2Runs = new Map();
      const readJson = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); };
      const sendJson = (res, code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
      server.middlewares.use('/editor-api/ktx2-probe', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        //ffmpeg too: the size pass needs it for models, sounds and object textures (null = not found).
        const ffmpeg = await ffmpegVersion().catch(() => null);
        try { sendJson(res, 200, {tools: (await ktx2.probe()).map((t) => t.kind + ' ' + t.version), ffmpeg}); }
        catch (err) { sendJson(res, 200, {tools: [], ffmpeg, error: String(err && err.message || err)}); }
      });
      //Real memory numbers for the status bar. Firefox has no performance.memory, and the
      //editor's hard crashes were KERNEL OOM kills of firefox-bin (the process holding the
      //WebGL context: the NVIDIA GL driver pages over-subscribed VRAM into system RAM), so
      //the only honest readout is the OS's. Linux only; anything missing comes back null.
      server.middlewares.use('/editor-api/sys-mem', async (req, res, next) => {
        if (req.method !== 'POST' && req.method !== 'GET') return next();
        sendJson(res, 200, await sysMem());
      });
      server.middlewares.use('/editor-api/ktx2-layer', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const q = new URL(req.url, 'http://x').searchParams;
          const w = +q.get('w'), h = +q.get('h'), layer = +q.get('layer'), map = q.get('map');
          if (!PROJECT_ID_RE.test(String(q.get('project'))) || !KTX2_JOB_RE.test(String(q.get('job'))) ||
              !ktx2.MAP_SETTINGS[map] || !(w > 0 && w <= 8192) || !(h > 0 && h <= 8192) || !(layer >= 0 && layer < 256)) {
            res.statusCode = 400; res.end('expected ?project&job&map=albedo|normal|orm&layer&w&h'); return;
          }
          const chunks = [];
          let size = 0;
          for await (const c of req) { size += c.length; if (size > w * h * 4) break; chunks.push(c); }
          const base = await projectDir(q.get('project'));
          const out = await ktx2.writeLayer(path.join(base, '.dist-cache', 'ktx2-src', q.get('job')), map, layer, w, h, Buffer.concat(chunks));
          sendJson(res, 200, Object.assign({ok: true}, out));
        } catch (err) { res.statusCode = 500; res.end(String(err && err.message || err)); }
      });
      server.middlewares.use('/editor-api/ktx2-bake', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const body = await readJson(req);
          if (!PROJECT_ID_RE.test(String(body.project)) || !KTX2_JOB_RE.test(String(body.job)) ||
              !(body.layers > 0) || !(body.w > 0) || !(body.h > 0)) {
            res.statusCode = 400; res.end('expected { project, job, layers, w, h, dest }'); return;
          }
          const base = await projectDir(body.project);
          const dist = path.join(base, 'dist');
          const destDir = resolveWithin(dist, String(body.dest || 'materials/arrays'));
          if (!destDir) { res.statusCode = 403; res.end('path traversal blocked'); return; }
          const jobDir = path.join(base, '.dist-cache', 'ktx2-src', body.job);
          const id = body.project + ':' + body.job;
          const run = {state: 'running', step: 'starting', started: Date.now()};
          ktx2Runs.set(id, run);
          ktx2.bakeJob({jobDir, destDir, cacheDir: path.join(base, '.dist-cache', 'ktx2'),
                        spec: {layers: body.layers | 0, w: body.w | 0, h: body.h | 0, settings: body.settings || {}},
                        onProgress: (i, n, map) => { run.step = map + ' (' + i + '/' + n + ')'; run.done = i; run.total = n; run.map = map; }})
            .then((r) => { run.state = 'done'; run.result = r; },
                  (e) => { run.state = 'error'; run.error = String(e && e.message || e); })
            .finally(() => fs.rm(jobDir, {recursive: true, force: true}).catch(() => {}));
          sendJson(res, 200, {id});
        } catch (err) { res.statusCode = 500; res.end(String(err && err.message || err)); }
      });
      server.middlewares.use('/editor-api/ktx2-status', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        const q = new URL(req.url, 'http://x').searchParams;
        const run = ktx2Runs.get(String(q.get('id')));
        if (!run) { sendJson(res, 404, {state: 'unknown'}); return; }
        sendJson(res, 200, run);
        if (run.state !== 'running') ktx2Runs.delete(String(q.get('id')));
      });

      //Compile Land's tidy-up: delete what a build no longer ships. dist/ is written file by
      //file and nothing ever removed a file, so a sound or model that was in an earlier build
      //(or is simply no longer placed) kept riding along in the folder that gets uploaded.
      //Deliberately narrow: only the direct children of dist/<one of the asset folders>, and
      //only the names NOT listed in `keep` (the build's own plan). Same roots and traversal
      //guard as the writes above.
      server.middlewares.use('/editor-api/prune-dist', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const w = await resolveWrite(body.root, body.path);
          if (!w.target) { res.statusCode = w.status; res.end(w.error); return; }
          const dir = w.target;
          if (path.basename(path.dirname(dir)) !== 'dist' ||
              !['objects', 'sounds', 'cookies', 'soundscape-textures'].includes(path.basename(dir)) ||
              !Array.isArray(body.keep)) {
            res.statusCode = 403; res.end('not a prunable dist folder'); return;
          }
          const keep = new Set(body.keep.map(String));
          let names = [];
          try { names = await fs.readdir(dir); } catch (e) { names = []; }
          const removed = [];
          for (const n of names) {
            if (keep.has(n)) continue;
            await fs.rm(path.join(dir, n), {recursive: true, force: true});
            removed.push(n);
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, removed}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Delete a project's grid-asset files (assets/<id>.bin) that save no longer references.
      //save.js calls this right AFTER writing assets.json, with `keep` = the files that manifest
      //lists. Deliberately narrow and conservative:
      //  · only a directory named `assets` with an assets.json beside it (a project's grid store);
      //  · only names shaped like a grid id (<prefix>-<n>-<n>.bin), never anything else in there;
      //  · and any id that appears in a layers*.json* file (e.g. a hand-made backup of the stack)
      //    or masks.json in the project folder is KEPT, so restoring such a backup still works.
      server.middlewares.use('/editor-api/prune-grid-assets', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const w = await resolveWrite(body.root, body.path);
          if (!w.target) { res.statusCode = w.status; res.end(w.error); return; }
          const dir = w.target, proj = path.dirname(dir);
          let hasManifest = false;
          try { await fs.access(path.join(proj, 'assets.json')); hasManifest = true; } catch (e) {}
          if (path.basename(dir) !== 'assets' || !hasManifest || !Array.isArray(body.keep)) {
            res.statusCode = 403; res.end('not a project grid-asset folder'); return;
          }
          const GRID = /^[a-z]+-\d+-\d+\.bin$/;
          const keep = new Set(body.keep.map(String));
          //Ids named by any stack backup / the mask library beside the project.
          let siblings = [];
          try { siblings = await fs.readdir(proj); } catch (e) {}
          for (const n of siblings) {
            if (!(n.startsWith('layers') && n.includes('.json')) && n !== 'masks.json') continue;
            let text = '';
            try { text = await fs.readFile(path.join(proj, n), 'utf8'); } catch (e) { continue; }
            const ids = text.match(/[a-z]+-\d+-\d+/g) || [];
            for (const id of ids) keep.add(id + '.bin');
          }
          let names = [];
          try { names = await fs.readdir(dir); } catch (e) { names = []; }
          const removed = [];
          let bytes = 0;
          for (const n of names) {
            if (!GRID.test(n) || keep.has(n)) continue;
            const f = path.join(dir, n);
            try { bytes += (await fs.stat(f)).size; await fs.rm(f, {force: true}); removed.push(n); } catch (e) {}
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, removed, bytes}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Serve the projects root read-only at /projects/*.
      //
      //This mount is what makes projects-outside-the-repo possible at all. Tiles,
      //textures, GLBs and audio are fetched as PLAIN URLs by the RUNTIME (the tile
      //streamers, MaterialLibrary, the GLB loaders) — not by editor code that could be
      //taught a new convention. Vite's static server only covers the repo root, so
      //without this every one of those fetches 404s the moment a world moves out.
      //
      //Modelled on the echo-engine mount below, with two fixes: the full traversal
      //guard (see resolveWithin) and the MIME types a world actually needs.
      server.middlewares.use('/projects', async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        try {
          const rel = decodeURIComponent((req.url || '').split('?')[0]).replace(/^\/+/, '');
          const target = await resolveProjectFile(rel);
          if (!target) {
            res.statusCode = 403;
            res.end('path traversal blocked');
            return;
          }
          const data = await fs.readFile(target);
          res.statusCode = 200;
          res.setHeader('Content-Type', PROJECT_MIME[path.extname(target).toLowerCase()] || 'application/octet-stream');
          //Tiles are rewritten IN PLACE by save/bake at the same URL, so a cached tile
          //is stale terrain that looks like a bug in the compositor. Never cache.
          res.setHeader('Cache-Control', 'no-store');
          res.end(req.method === 'HEAD' ? undefined : data);
        } catch (err) {
          res.statusCode = (err && (err.code === 'ENOENT' || err.code === 'EISDIR')) ? 404 : 500;
          res.end(String(err && err.message || err));
        }
      });

      //List every world under the projects root. A directory is a project iff it holds
      //<name>.aland OR (legacy) a map.json — a folder hand-copied in without a manifest
      //still opens, and gets one written on its first save.
      //
      //The Start Page's recents list was localStorage-only, so it could offer projects
      //that no longer existed and miss ones created outside the editor. This is the
      //ground truth.
      server.middlewares.use('/editor-api/list-projects', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          //Candidates: every folder under the projects root, plus every registered
          //project that lives elsewhere. A registered id wins over a same-named folder.
          const reg = await readRegistry();
          const cands = new Map();
          try {
            for (const e of await fs.readdir(projectsRoot, {withFileTypes: true})) {
              if (e.isDirectory() && !e.name.startsWith('.')) cands.set(e.name, path.join(projectsRoot, e.name));
            }
          } catch (e) {
            //No projects root yet (fresh machine) is fine — `root` lets the Start Page say
            //WHERE it looked, which "no projects found" alone never could.
            if (e.code !== 'ENOENT') throw e;
          }
          for (const [id, dir] of Object.entries(reg)) cands.set(id, dir);
          const out = [];
          for (const [id, dir] of cands) {
            const mapPath = path.join(dir, 'map.json');
            const alandPath = path.join(dir, id + '.aland');
            try {
              const map = JSON.parse(await fs.readFile(mapPath, 'utf8'));
              const b = map.bounds || {};

              let manifest = null, formatVersion = null;
              try {
                const doc = JSON.parse(await fs.readFile(alandPath, 'utf8'));
                if (doc && doc.__aland__ === 'A-LAND-PROJECT') {
                  manifest = true;
                  formatVersion = doc.formatVersion || null;
                }
              } catch (e3) { /* legacy project — no manifest yet */ }

              //Prefer the manifest's mtime when there is one: it is written last by a
              //save, so it is the truest "when did I last work on this".
              const st = await fs.stat(manifest ? alandPath : mapPath);

              out.push({
                name: id,
                //The project ID: the bare name, which is what ?project= and the sanitizer want.
                path: id,
                dir,                       //absolute, so the UI can answer "where is it?"
                external: Object.prototype.hasOwnProperty.call(reg, id),
                size: b.size || null,
                heightEncoding: b.heightEncoding || b.verticalRange || null,
                baseHeight: (b.baseHeight == null ? null : b.baseHeight),
                schema: map.version || null,
                manifest: !!manifest,
                formatVersion,
                modified: st.mtimeMs,
              });
            } catch (e2) { /* not a project (no/!parseable map.json) — skip */ }
          }
          out.sort((a, b) => b.modified - a.modified);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, projects: out, root: projectsRoot}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Browse the machine's folders for the Start Page's folder picker. A browser cannot
      //hand a web page an absolute path, so the picker is drawn by the page and fed from
      //here. Directories only — file names are never listed — and dev-server-only, like
      //the rest of this API.
      server.middlewares.use('/editor-api/list-dirs', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const q = new URL(req.url, 'http://x').searchParams;
          let dir = q.get('path') || projectsRoot;
          if (!path.isAbsolute(dir)) { res.statusCode = 400; res.end('absolute path required'); return; }
          dir = path.resolve(dir);
          let entries;
          try { entries = await fs.readdir(dir, {withFileTypes: true}); }
          catch (e) {
            //A folder that is not there yet (a fresh projects root) falls back to its
            //nearest existing parent rather than failing the picker.
            if (e.code === 'ENOENT') { dir = path.dirname(dir); entries = await fs.readdir(dir, {withFileTypes: true}); }
            else throw e;
          }
          const dirs = [];
          for (const e of entries) {
            if (!e.isDirectory() || e.name.startsWith('.')) continue;
            const isProject = await fs.stat(path.join(dir, e.name, 'map.json')).then(() => true, () => false);
            dirs.push({name: e.name, isProject});
          }
          dirs.sort((a, b) => a.name.localeCompare(b.name));
          const parent = path.dirname(dir);
          const isProject = await fs.stat(path.join(dir, 'map.json')).then(() => true, () => false);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, path: dir, parent: parent === dir ? null : parent,
                                  home: os.homedir(), projectsRoot, isProject, dirs}));
        } catch (err) {
          res.statusCode = (err && (err.code === 'EACCES' || err.code === 'EPERM')) ? 403 : 500;
          res.end(String(err && err.message || err));
        }
      });

      //Open the OS's own file dialog on the machine running this dev server (that is the
      //user's machine) and return what they chose. mode=folder picks a directory;
      //mode=aland picks a project file. 501 when no dialog program exists, so the page can
      //fall back to its in-app folder picker. Returns {path:null} on cancel.
      server.middlewares.use('/editor-api/pick-path', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const q = new URL(req.url, 'http://x').searchParams;
          const folder = q.get('mode') === 'folder';
          let start = q.get('start') || '';
          if (!path.isAbsolute(start) || !(await fs.stat(start).then((st) => st.isDirectory(), () => false))) start = os.homedir();
          const {spawn} = await import('node:child_process');
          //`start` reaches the dialog scripts as an argument / environment variable, never
          //spliced into script text — a folder name with a quote in it must stay a name.
          const run = (cmd, args) => new Promise((resolve) => {
            let out = '';
            let child;
            try { child = spawn(cmd, args, {env: {...process.env, ALAND_PICK_START: start}}); } catch (e) { resolve({missing: true}); return; }
            child.on('error', (e) => resolve({missing: e.code === 'ENOENT'}));
            child.stdout.on('data', (d) => { out += d; });
            child.on('close', (code) => resolve({code, out: out.trim()}));
          });
          const title = folder ? 'Choose a folder' : 'Find an A-Land project';
          const attempts = [];
          if (process.platform === 'darwin') {
            const script = folder
              ? `POSIX path of (choose folder with prompt "${title}" default location POSIX file (item 1 of argv))`
              : `POSIX path of (choose file with prompt "${title}" of type {"aland"} default location POSIX file (item 1 of argv))`;
            attempts.push(['osascript', ['-e', 'on run argv', '-e', script, '-e', 'end run', start]]);
          } else if (process.platform === 'win32') {
            const ps = folder
              ? `Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.SelectedPath=$env:ALAND_PICK_START; if($d.ShowDialog() -eq 'OK'){$d.SelectedPath}`
              : `Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.OpenFileDialog; $d.InitialDirectory=$env:ALAND_PICK_START; $d.Filter='A-Land project (*.aland)|*.aland'; if($d.ShowDialog() -eq 'OK'){$d.FileName}`;
            attempts.push(['powershell', ['-NoProfile', '-Command', ps]]);
          } else {
            const dir = start.replace(/\/?$/, '/');
            attempts.push(['zenity', ['--file-selection', '--title=' + title, '--filename=' + dir,
              ...(folder ? ['--directory'] : ['--file-filter=A-Land project | *.aland'])]]);
            attempts.push(['kdialog', folder ? ['--getexistingdirectory', start, '--title', title]
              : ['--getopenfilename', start, '*.aland|A-Land project', '--title', title]]);
          }
          for (const [cmd, args] of attempts) {
            const r = await run(cmd, args);
            if (r.missing) continue;
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            //Non-zero exit with no output is the dialog being cancelled.
            const chosen = r.code === 0 && r.out ? r.out.replace(/\/+$/, '') || '/' : null;
            res.end(JSON.stringify({ok: true, path: chosen}));
            return;
          }
          res.statusCode = 501;
          res.end('no native file dialog available on this machine');
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Add an existing world folder (anywhere on disk) to the project list. The world is
      //not copied: it is registered in place under a bare id, so edits land in the folder
      //the user pointed at.
      server.middlewares.use('/editor-api/import-project', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof body.dir !== 'string' || !path.isAbsolute(body.dir)) {
            res.statusCode = 400; res.end('expected { dir: <absolute folder>, name?: <project name> }'); return;
          }
          const dir = path.resolve(body.dir);
          try { JSON.parse(await fs.readFile(path.join(dir, 'map.json'), 'utf8')); }
          catch (e) {
            res.statusCode = 400;
            res.end('"' + dir + '" is not a world folder — it has no readable map.json');
            return;
          }
          const base = path.basename(dir);
          const id = String(body.name || base).trim();
          if (!PROJECT_ID_RE.test(id)) {
            res.statusCode = 400;
            res.end('project name must be 1-64 chars of letters, digits, dot, dash or underscore (got "' + id + '")');
            return;
          }
          const reg = await readRegistry();
          //Already in the list (same folder)? Idempotent — hand back the existing id.
          for (const [rid, rdir] of Object.entries(reg)) {
            if (path.resolve(rdir) === dir) { res.statusCode = 200; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ok: true, id: rid, dir, already: true})); return; }
          }
          if (path.dirname(dir) === path.resolve(projectsRoot) && base === id) {
            res.statusCode = 200; res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ok: true, id, dir, already: true})); return;
          }
          const taken = Object.prototype.hasOwnProperty.call(reg, id) ||
            await fs.stat(path.join(projectsRoot, id)).then(() => true, () => false);
          if (taken) {
            res.statusCode = 409;
            res.end('a project named "' + id + '" is already in your list — give this one a different name');
            return;
          }
          //The manifest is <id>.aland. If the project is imported under a new name, carry
          //the folder's existing manifest across so its settings are not lost to a
          //freshly synthesized one.
          if (id !== base) {
            const from = path.join(dir, base + '.aland'), to = path.join(dir, id + '.aland');
            const hasTo = await fs.stat(to).then(() => true, () => false);
            if (!hasTo) await fs.copyFile(from, to).catch(() => {});
          }
          reg[id] = dir;
          await writeRegistry(reg);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, id, dir}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Scaffold a new flat world by shelling out to src/python/new-world.sh.
      //
      //Python rather than generating tiles in the browser: an 8192 m world is 4095
      //tiles per pyramid, so a client-side scaffold means several thousand POSTs,
      //where the baker writes the lot in about four seconds. The wrapper script owns
      //its own venv, so there is nothing to install here.
      server.middlewares.use('/editor-api/new-world', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

          //Name becomes a directory: allow only a safe slug, never a path.
          const name = String(body.name || '').trim();
          if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(name)) {
            res.statusCode = 400;
            res.end('name must be 1-64 chars of letters, digits, dash or underscore');
            return;
          }
          //Absent → default. PRESENT but out of range → reject, never silently substitute:
          //quietly turning a requested 99 m world into a 4096 m one is the sort of thing
          //you only discover much later, wondering why the map is the wrong size.
          let bad = null;
          const num = (v, lo, hi, dflt, label) => {
            if (v === undefined || v === null || v === '') return dflt;
            const n = Number(v);
            if (!Number.isFinite(n) || n < lo || n > hi) {
              bad = bad || `${label} must be a number in [${lo}, ${hi}] (got ${JSON.stringify(v)})`;
              return dflt;
            }
            return n;
          };
          const size = Math.round(num(body.size, 256, 65536, 4096, 'size'));
          const depth = Math.round(num(body.depth, 256, 65536, size, 'depth'));
          const encLo = num(body.encLo, -100000, 100000, 0, 'encLo');
          const encHi = num(body.encHi, -100000, 100000, 4000, 'encHi');
          if (!bad && !(encHi > encLo)) bad = 'envelope needs max > min';
          const baseH = num(body.baseHeight, encLo, encHi, encLo, 'baseHeight');
          //Absent = no sea (the .aland gets no settings.water.seaLevelM).
          const seaLevel = num(body.seaLevel, encLo, encHi, null, 'seaLevel');
          if (bad) { res.statusCode = 400; res.end(bad); return; }

          //Never scaffold into a folder that already exists. The Python guard checks the
          //same thing, but doing it here too means the UI gets a clean 409 to show
          //instead of a subprocess stderr dump — and the check is on the FOLDER, not on
          //map.json: a name that already names a directory would otherwise mix a new
          //world's tiles in with whatever was there.
          //`parent` lets the user create the world somewhere other than the projects
          //root. It must be an existing absolute directory; the world then registers
          //itself so its bare id still resolves.
          let parent = projectsRoot;
          if (body.parent !== undefined && body.parent !== null && body.parent !== '') {
            parent = path.resolve(String(body.parent));
            let ok = false;
            try { ok = (await fs.stat(parent)).isDirectory(); } catch (e) {}
            if (!path.isAbsolute(String(body.parent)) || !ok) {
              res.statusCode = 400;
              res.end('parent folder does not exist: ' + body.parent);
              return;
            }
          }
          const external = path.resolve(parent) !== path.resolve(projectsRoot);
          const dest = path.join(parent, name);
          const reg0 = await readRegistry();
          let exists = true;
          try { await fs.stat(dest); } catch (e) { exists = false; }
          //The id must also be free: a registered project elsewhere, or a folder of that
          //name in the projects root, would shadow or be shadowed by this one.
          const idTaken = Object.prototype.hasOwnProperty.call(reg0, name) ||
            (external && await fs.stat(path.join(projectsRoot, name)).then(() => true, () => false));
          if ((exists && body.overwrite !== true) || idTaken) {
            res.statusCode = 409;
            res.end(idTaken ? 'a project named "' + name + '" already exists — pick another name'
                            : 'a folder named "' + name + '" already exists in ' + parent +
                              ' — pick another name');
            return;
          }

          const args = [
            '--name', name,
            '--out', dest,
            '--size', String(size),
            '--depth', String(depth),
            '--envelope', String(encLo), String(encHi),
            '--base-height', String(baseH),
          ];
          if (seaLevel !== null) args.push('--sea-level', String(seaLevel));
          //How Compile Land ships textures (project-file.js textureCompression); absent = the default.
          if (['off', 'small', 'balanced', 'quality'].includes(body.textureCompression)) args.push('--texture-compression', body.textureCompression);
          //The name as typed, for the .aland only (the folder is `name`). Control characters
          //stripped and length capped; it is passed as one argv entry, never through a shell.
          const title = String(body.title || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
          if (title) args.push('--title', title);
          //`overwrite` is the only way to reuse a folder, and it is explicit. The old
          //`force` passthrough made destroying an existing world a one-key difference
          //from creating a new one.
          if (body.overwrite === true) args.push('--force');

          const {spawn} = await import('node:child_process');
          const script = path.resolve(projectRoot, 'src/python/new-world.sh');
          const child = spawn('bash', [script, ...args], {cwd: projectRoot});
          let out = '', errOut = '';
          child.stdout.on('data', (d) => { out += d; });
          child.stderr.on('data', (d) => { errOut += d; });
          const code = await new Promise((resolve) => child.on('close', resolve));
          if (code !== 0) {
            res.statusCode = 500;
            res.end((errOut || out || 'new-world.sh failed').trim());
            return;
          }
          if (external) {
            const reg = await readRegistry();
            reg[name] = dest;
            await writeRegistry(reg);
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          //`path` is the project ID (what ?project= and the sanitizer want), `dir` the
          //absolute folder for anything that wants to show the user where it landed.
          res.end(JSON.stringify({ok: true, path: name, dir: dest, log: out.trim()}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });
    }
  };
}

//Serve the sibling echo-engine repo's files at /echo-engine/* so the editor can load the
//REAL runtime spatializer for listen-here audition (listener = editor camera). Source files,
//not the dist concat — during co-development the editor should always hear current echo src.
//Read-only GETs with the same traversal guard as the write API; dev-server-only (an Electron
//build would vendor echo-engine properly).
const echoRoot = path.resolve(projectRoot, '../echo-engine');
const ECHO_MIME = { '.js': 'text/javascript', '.json': 'application/json', '.map': 'application/json' };
function echoEnginePlugin() {
  return {
    name: 'a-land-echo-engine',
    configureServer(server) {
      server.middlewares.use('/echo-engine', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const rel = decodeURIComponent((req.url || '').split('?')[0]).replace(/^\/+/, '');
          const target = resolveWithin(echoRoot, rel);
          if (!target) {
            res.statusCode = 403;
            res.end('path traversal blocked');
            return;
          }
          const data = await fs.readFile(target);
          res.statusCode = 200;
          res.setHeader('Content-Type', ECHO_MIME[path.extname(target)] || 'application/octet-stream');
          res.end(data);
        } catch (err) {
          res.statusCode = (err && err.code === 'ENOENT') ? 404 : 500;
          res.end(String(err && err.message || err));
        }
      });
    }
  };
}

//DEV-ONLY relay for live audio streams, so internet radio can be AUDITIONED in the editor.
//
//Web Audio cannot touch a cross-origin stream that doesn't send Access-Control-Allow-Origin:
//the element plays but the graph renders silence ("tainted"). Almost no public radio station
//sends CORS headers — OCRemix/Rainwave, for one, sends none — so without this, pointing an
//emitter at a station would be silent for a reason nothing on screen explains.
//
//This relays the bytes and adds the header. Two things it deliberately is NOT:
//  · It is not a shipping solution. A COMPILED build has no vite server, so a stream that
//    lacks CORS will still be silent in the game. `corsOk` below is what the editor uses to
//    tell you that up front rather than letting you discover it after export.
//  · It is not general-purpose. http/https only, and it never follows the request anywhere
//    but the URL you asked for — this is a local dev server, but an unrestricted relay is
//    still not something to leave lying around.
//A radio station is on the public internet. Refuse anything that resolves into the dev
//machine's own network, so the relay can't reach local services. Redirects are followed
//by hand (stations bounce between hosts a lot) so every hop gets the same check.
//Returns the upstream Response, or null when a hop was refused.
//
//The check runs INSIDE the socket's own DNS lookup (publicLookup), so the address that was
//checked is the address that gets connected to. A separate lookup-then-fetch would resolve
//twice, and a rebinding DNS server could answer "public" to the check and "127.0.0.1" to
//the connect.
class PrivateAddressError extends Error {}
function publicLookup(hostname, options, cb) {
  dns.lookup(hostname, {all: true}).then((addrs) => {
    if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) {
      throw new PrivateAddressError('private or loopback address refused');
    }
    if (options && options.all) cb(null, addrs);
    else cb(null, addrs[0].address, addrs[0].family);
  }).catch((e) => cb(e));
}
//One GET with the pinned lookup. Resolves a fetch-Response-shaped object (ok, status,
//headers.get, body as a web ReadableStream) so the relay reads it the same way.
function requestPinned(url) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.get(url, {headers: {'Origin': 'http://localhost'}, lookup: publicLookup}, (res) => {
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        headers: {get: (k) => { const v = res.headers[String(k).toLowerCase()]; return v == null ? null : Array.isArray(v) ? v.join(', ') : v; }},
        body: Readable.toWeb(res),
        destroy: () => res.destroy()
      });
    });
    req.on('error', reject);
  });
}
async function fetchPublic(url) {
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    //An IP literal never goes through the lookup, so check it here (no DNS, so no race).
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isPrivateAddress(host)) return null;
    let r;
    try { r = await requestPinned(url); }
    catch (e) { if (e instanceof PrivateAddressError) return null; throw e; }
    const loc = r.status >= 300 && r.status < 400 && r.headers.get('location');
    if (!loc) return r;
    r.destroy();
    url = new URL(loc, url);
  }
  throw new Error('too many redirects');
}

function streamProxyPlugin() {
  return {
    name: 'a-land-stream-proxy',
    configureServer(server) {
      server.middlewares.use('/stream-proxy', async (req, res) => {
        const q = new URL(req.url || '', 'http://localhost').searchParams;
        const raw = q.get('url') || '';
        let target;
        try { target = new URL(raw); } catch { res.statusCode = 400; return res.end('bad url'); }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
          res.statusCode = 400; return res.end('only http/https');
        }
        //HEAD is used by the editor's "will this work when shipped?" check: we report the
        //UPSTREAM's CORS state rather than our own, since ours is the thing being faked.
        const probeOnly = req.method === 'HEAD';
        try {
          const upstream = await fetchPublic(target);
          if (!upstream) { res.statusCode = 403; return res.end('private or loopback address refused'); }
          const corsOk = !!upstream.headers.get('access-control-allow-origin');
          res.setHeader('X-Upstream-Cors', corsOk ? '1' : '0');
          res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
          if (probeOnly) { upstream.destroy(); res.statusCode = upstream.ok ? 200 : upstream.status; return res.end(); }
          if (!upstream.ok || !upstream.body) { upstream.destroy(); res.statusCode = upstream.status || 502; return res.end('upstream error'); }
          res.statusCode = 200;
          //Pipe the live body through. A radio stream never ends, so this stays open until
          //the client disconnects — which is exactly what we want.
          const reader = upstream.body.getReader();
          req.on('close', () => { try { reader.cancel(); } catch {} });
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(Buffer.from(value))) {
              await new Promise((r) => res.once('drain', r));
            }
          }
          res.end();
        } catch (err) {
          if (!res.headersSent) res.statusCode = 502;
          res.end(String((err && err.message) || err));
        }
      });
    }
  };
}

//--- production build (`pnpm build`, then `pnpm preview`) --------------------------------------
//Vite bundles the ES-module UI (editor/ui → hashed assets) but leaves classic <script>s alone: no
//type="module" means it neither bundles nor copies them. Those are the engine — the a-land
//runtime, the editor bridge, echo-engine — plus everything they fetch by URL at run time
//(worker scripts and their importScripts, brush tips, the shutter sound, the runtime files
//Compile Land copies into a world's dist/). So copy those trees verbatim, at the SAME URLs, and
//the built editor loads exactly what the dev one does.
const BUILD_DIR = path.resolve(here, 'build');
const BUILD_COPY = [
  [path.join(projectRoot, 'src/js'), 'src/js'],
  [path.join(projectRoot, 'editor/src'), 'editor/src'],
  [path.join(projectRoot, 'editor/tips'), 'editor/tips'],
  [path.join(projectRoot, 'editor/ui/sounds'), 'editor/ui/sounds'],
  [path.join(echoRoot, 'src/js'), 'echo-engine/src/js']
];
function copyEnginePlugin() {
  return {
    name: 'a-land-copy-engine',
    apply: 'build',
    async closeBundle() {
      for (const [from, to] of BUILD_COPY) await fs.cp(from, path.join(BUILD_DIR, to), {recursive: true});
    }
  };
}

//The editor API (writes, project listing, /projects/*), the echo-engine mount and the stream
//relay are middleware; a preview server has the same `middlewares`, so `vite preview` gets the
//same backend as `vite dev`. (Still a LOCAL server — see the security notes above.)
function alsoInPreview(plugin) {
  plugin.configurePreviewServer = plugin.configureServer;
  return plugin;
}

export default defineConfig({
  root: projectRoot,
  publicDir: false,
  appType: 'mpa',
  //The editor UI (editor/ui/*.jsx) is ES modules; JSX compiles to React's automatic runtime
  //(react/jsx-runtime), so a file needs no `import React` just to use JSX.
  esbuild: { jsx: 'automatic' },
  //Scan the editor's entry up front so React is pre-bundled before the first page load
  //(otherwise Vite discovers it mid-load and forces a full reload on a fresh cache).
  optimizeDeps: { entries: ['editor/index.html'] },
  plugins: [alsoInPreview(editorApiPlugin()), alsoInPreview(echoEnginePlugin()), alsoInPreview(streamProxyPlugin()), copyEnginePlugin()],
  build: {
    outDir: BUILD_DIR,
    emptyOutDir: true,
    rollupOptions: { input: path.resolve(projectRoot, 'editor/index.html') }
  },
  preview: { port: 4173, open: '/editor/' },
  server: {
    port: 5173,
    open: '/editor/',
    fs: {
      //Allow serving from project root; deny secrets.
      allow: [projectRoot],
      deny: ['.env', '.env.*', 'node_modules/.cache']
    }
  }
});
