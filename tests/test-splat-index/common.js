//common.js — shared harness for the per-texel splat-index guard checks.
//
//THE INVARIANT UNDER TEST: a splat texel carries SLOTS (material id, weight) pairs rather
//than a fixed set of global channels, and every consumer agrees on what that means.
//Concretely:
//  • the fold accumulates a layer's weight into its MATERIAL (two layers naming one
//    material sum), keeps the strongest SLOTS, and emits them strongest-first;
//  • anything that "filters" a splat — the shader's bilinear, the LOD morph, the coarse-tile
//    downsample — merges BY MATERIAL ID, because interpolating index bytes is meaningless
//    (the mean of material 3 and material 7 is material 5, an unrelated texture);
//  • where neighbours agree on their materials, all of that reduces to exactly the plain
//    weight arithmetic the old eight-global-channel pipeline did, so existing worlds are
//    unchanged;
//  • SLOTS is the same number in five places (both GLSL shaders, both GLSL strings inside
//    SplatGPU, the CPU fold, the mip generator) — drift there corrupts silently.
//
//Pure compute over typed arrays: loads the runtime under a bare ALand namespace with a stub
//THREE (only _writeSplat and the director touch it; foldTile and the mip generator are pure).

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

//Minimal THREE stub. TextureCompositor._writeSplat news up a DataTexture when a tile has no
//texture yet, and TerrainDirector allocates raycast scratch at module scope; nothing in
//these checks reads either back.
const THREE_STUB = {
  RGBAFormat: 'RGBAFormat', UnsignedByteType: 'UnsignedByteType', FloatType: 'FloatType',
  LinearFilter: 'LinearFilter', NearestFilter: 'NearestFilter',
  ClampToEdgeWrapping: 'ClampToEdgeWrapping', NoColorSpace: 'NoColorSpace',
  SRGBColorSpace: 'SRGBColorSpace',
  DataTexture: function(data, w, h){ this.image = {data: data, width: w, height: h}; this.isDataTexture = true; this.dispose = function(){}; },
  Raycaster: function(){ this.ray = {origin: {}, direction: {}}; },
  Vector2: function(){ this.set = function(){}; },
  Vector3: function(){ this.set = function(){}; this.copy = function(){}; },
  Matrix4: function(){ this.identity = function(){ return this; }; },
  Object3D: function(){ this.add = function(){}; }
};

function loadALand(files){
  const ALand = {core: {}, runtime: {}};
  const g = {ALand: ALand, THREE: THREE_STUB, console: console};
  files.forEach(function(f){
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    new Function('ALand', 'THREE', 'console', src)(ALand, THREE_STUB, console);
  });
  return ALand;
}

function readGlsl(name){
  return fs.readFileSync(path.join(ROOT, 'src/glsl/terrain/' + name), 'utf8');
}
function readSrc(rel){
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

//--- tiny assertion harness (matches the other suites' output shape) ------------
let passed = 0, failed = 0;
function ok(cond, msg){
  if(cond){ passed++; console.log('[ ok ] ' + msg); }
  else { failed++; console.log('[FAIL] ' + msg); }
}
function near(a, b, tol, msg){
  ok(Math.abs(a - b) <= tol, msg + ' — ' + a + ' vs ' + b + ' (tol ' + tol + ')');
}
function eqArr(a, b, msg){
  let same = a.length === b.length;
  if(same) for(let i = 0; i < a.length; i++) if(a[i] !== b[i]){ same = false; break; }
  ok(same, msg + (same ? '' : ' — got [' + Array.from(a).join(',') + '] want [' + Array.from(b).join(',') + ']'));
}
function done(name){
  console.log((failed ? '✗ ' : '✓ ') + name + ': ' + passed + ' passed, ' + failed + ' failed');
  if(failed) process.exit(1);
}

//--- the model the shader implements -------------------------------------------
//SLOTS-entry (id, weight) accumulator, byte-for-byte the logic in terrain.frag's
//splatAccum / SplatGPU's slotsAccum / mip-generator's accum. Kept here as an INDEPENDENT
//reimplementation so a check failing means the three real ones disagree with the spec,
//not that they disagree with a copy of themselves.
const SLOTS = 8, EMPTY = 255;

function newSlots(){
  return {ids: new Array(SLOTS).fill(EMPTY), wts: new Array(SLOTS).fill(0)};
}
function accum(s, id, w){
  if(w <= 0 || id < 0 || id >= EMPTY) return;
  let weakest = 0, weakestW = Infinity;
  for(let i = 0; i < SLOTS; i++){
    if(s.ids[i] === id){ s.wts[i] += w; return; }
    if(s.wts[i] < weakestW){ weakestW = s.wts[i]; weakest = i; }
  }
  if(w > weakestW){ s.ids[weakest] = id; s.wts[weakest] = w; }
}
function normalize(s){
  const sum = s.wts.reduce((a, b) => a + b, 0);
  if(sum > 0.001) for(let i = 0; i < SLOTS; i++) s.wts[i] /= sum;
  else for(let i = 0; i < SLOTS; i++) s.wts[i] = 0;
  return s;
}
//Total weight per material, as a plain {id: weight} map — the form that makes
//"did the merge conserve energy" easy to state.
function byMaterial(s){
  const out = {};
  for(let i = 0; i < SLOTS; i++){
    if(s.wts[i] <= 0 || s.ids[i] === EMPTY) continue;
    out[s.ids[i]] = (out[s.ids[i]] || 0) + s.wts[i];
  }
  return out;
}

//A tile as the shader sees it: read texel (x,y)'s eight (id, weight) pairs out of the four
//RGBA byte halves. Weights come back as bytes, not normalized — the caller scales.
function texelSlots(halves, w, x, y, i){
  const o = ((y * w) + x) * 4;
  const out = [];
  for(let c = 0; c < 4; c++) out.push([halves.idx[o + c], halves.splat[o + c]]);
  for(let c = 0; c < 4; c++) out.push([halves.idx2[o + c], halves.splat2[o + c]]);
  return out;
}

//terrain.frag's gatherSplatTile + resolveSplat, in JS. `tiles` = [{halves, w, h, u, v,
//lodW}] — normally the own tile at (1-morphT) and the parent at morphT.
function resolveSplat(tiles){
  const s = newSlots();
  tiles.forEach(function(t){
    if(t.lodW <= 0.001) return;
    //Continuous texel coordinate: integers land on texel CENTERS, which is what makes this
    //kernel reproduce hardware bilinear exactly.
    const tcx = t.u * t.w - 0.5, tcy = t.v * t.h - 0.5;
    const bx = Math.floor(tcx), by = Math.floor(tcy);
    const fx = tcx - bx, fy = tcy - by;
    const k = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
    for(let q = 0; q < 4; q++){
      const kw = k[q] * t.lodW;
      if(kw <= 0.0005) continue;
      const px = Math.min(Math.max(bx + (q & 1), 0), t.w - 1);
      const py = Math.min(Math.max(by + (q >> 1), 0), t.h - 1);
      texelSlots(t.halves, t.w, px, py).forEach(function(p){
        accum(s, p[0], p[1] / 255 * kw);
      });
    }
  });
  return normalize(s);
}

module.exports = {
  ROOT, THREE_STUB, loadALand, readGlsl, readSrc,
  ok, near, eqArr, done,
  SLOTS, EMPTY, newSlots, accum, normalize, byMaterial, texelSlots, resolveSplat
};
