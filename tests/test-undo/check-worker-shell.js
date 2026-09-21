//check-worker-shell.js — runs the REAL layer-replay-worker.js file, its own importScripts list
//and all, the way a browser would (2026-09-20).
//
//check-worker-replay proves LayerReplayJob's logic by calling it in-process, against a FILE LIST
//THIS TEST CHOOSES. That cannot notice the worker's own list going stale — and it did: the
//texture-array pass made every height write call ALand.runtime.streaming.tileTouched (TileCache.js),
//the worker never imported TileCache.js, and EVERY worker replay threw
//  "can't access property "tileTouched", ALand.runtime.streaming is undefined"
//and fell back to the main thread — the freeze the worker exists to prevent, reported only as a
//console line on page load. So: execute the shell file verbatim, post it a real replay, and
//require a 'done' that actually changed the ground.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const WORKER = path.join(ROOT, 'editor/src/layer-replay-worker.js');

let pass = 0, fail = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(ok) pass++; else fail++;
}

const posted = [];
const self = { postMessage: (m) => posted.push(m) };
self.self = self;
const missing = [];
self.importScripts = function(){
  for(const url of arguments){
    const file = path.join(ROOT, String(url).replace(/^\/+/, ''));
    if(!fs.existsSync(file)){ missing.push(url); continue; }
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  }
};
const ctx = vm.createContext(Object.assign(self, { console, Date, Math, Float32Array, Uint8Array,
  Uint16Array, Int32Array, Uint32Array, Float64Array, Map, Set, Object, Array, JSON, Error }));

let loadErr = null;
try { vm.runInContext(fs.readFileSync(WORKER, 'utf8'), ctx, { filename: WORKER }); }
catch(e){ loadErr = e; }
check(!loadErr, 'the worker shell loads with its own importScripts list',
      loadErr ? loadErr.message : null);
check(missing.length === 0, 'every importScripts path exists', missing.join(', ') || null);
check(typeof self.onmessage === 'function', 'the shell installs onmessage');

if(!loadErr && typeof self.onmessage === 'function'){
  const N = 256;
  const data = new Float32Array(N * N).fill(0.5);
  self.onmessage({ data: {
    cmd: 'replay', tileSize: N, maxLod: 0, verticalRange: [0, 100],
    tiles: [{ id: 0, lod: 0, x: 0, y: 0, width: N, height: N, data }],
    ops: [{ action: 1, layerId: 'L1', kind: 'stroke', toolId: 'raise',
            payload: { radius: 10, strength: 0.35, invert: false,
                       dabs: [{ worldX: 128, worldZ: 128, rotation: 0 }] } }],
    tips: {}, bakes: {}, boundary: null
  }});
  const err = posted.find(m => m && m.type === 'error');
  const done = posted.find(m => m && m.type === 'done');
  check(!err, 'a replay does not post an error', err ? err.message : null);
  check(!!done, 'a replay posts done');
  let moved = 0;
  if(done && done.final && done.final.tiles){
    for(const k in done.final.tiles){
      const t = done.final.tiles[k];
      for(let i = 0; i < t.length; i++) if(Math.abs(t[i] - 0.5) > 1e-6) moved++;
    }
  }
  check(moved > 0, 'the replayed raise stroke actually changed the ground', moved + ' texel(s)');
}

console.log(fail ? `✗ check-worker-shell: ${pass} passed, ${fail} failed`
                 : `all checks passed (${pass})`);
process.exit(fail ? 1 : 0);
