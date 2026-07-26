//check-gpu-pack.js — SplatGPU's coverage PACKING, headless.
//
//The fold itself needs a GPU, but the thing it folds does not: _assignCovSlots + _pack build
//two plain typed arrays (the coverage array texture and the spec table), and the shader is a
//pure function of them. So the encoding is fully checkable here, which matters because the
//packing was just changed to stop writing a full 65,536-texel channel for every layer on
//every tile — base/fill layers (constant 1) and paint layers with no buffer on this tile
//(constant 0) now carry their coverage in the spec instead of in pixels.
//
//THE INVARIANT: decoding the pack the way the fragment shader decodes it must yield, for
//every layer and every texel, exactly the coverage the fold is supposed to see —
//  base/fill → 1, paint with a buffer → that buffer, paint without one → 0
//— regardless of how the channels happen to be allocated.

const C = require('./common');

//DataArrayTexture/DataTexture stubs: _pack only sets needsUpdate on them.
const THREE = Object.assign({}, C.THREE_STUB, {
  DataArrayTexture: function(data, w, h, d){
    this.image = {data, width: w, height: h, depth: d};
    this.dispose = function(){};
  }
});

const fs = require('fs');
const path = require('path');
const ALand = {core: {}, runtime: {}};
new Function('ALand', 'THREE', 'console',
  fs.readFileSync(path.join(C.ROOT, 'src/js/runtime/layers/SplatGPU.js'), 'utf8'))(ALand, THREE, console);

const SplatGPU = ALand.runtime.layers.SplatGPU;

let passed = 0, failed = 0;
function ok(cond, msg, detail){
  if(cond){ passed++; console.log('[ ok ] ' + msg); }
  else { failed++; console.log('[FAIL] ' + msg + (detail != null ? ' — ' + detail : '')); }
}

//A renderer-less instance: everything below the render call is plain buffer math.
function makeGpu(){
  const g = Object.create(SplatGPU.prototype);
  g.renderer = null;
  return g;
}

//What the layer stack MEANS, independent of how it is packed — the spec the decode must meet.
function expectedCoverage(lay, p){
  if(lay.mode === 'base' || lay.mode === 'fill') return 255;
  return lay.coverage ? Math.max(0, Math.min(255, Math.round(lay.coverage[p] * 255))) : 0;
}

//Decode exactly as the fragment shader does:
//  int covSlot = int(s2.z);
//  float cov = covSlot >= 0 ? texelFetch(u_cov, ivec3(px, covSlot >> 2), 0)[covSlot & 3] : s2.w;
//Returned in 0..255 so it compares against the byte the packer wrote.
function decode(g, k, p, n){
  const specW = g._specW;
  const r2 = (2 * specW + k) * 4;
  const slot = g._specBuf[r2 + 2];
  if(slot < 0) return Math.round(g._specBuf[r2 + 3] * 255);
  return g._covBuf[(slot >> 2) * n * 4 + p * 4 + (slot & 3)];
}

function pack(g, layers, n){
  const nCov = g._assignCovSlots(layers);
  g._ensureInput(4, Math.ceil(n / 4) || 1, nCov);
  //_ensureInput sizes from w*h; force the buffer to the texel count the checks use.
  if(g._covBuf.length < n * 4 * Math.max(1, Math.ceil(nCov / 4))){
    g._covBuf = new Uint8Array(n * 4 * Math.max(1, Math.ceil(nCov / 4)));
  }
  g._ensureSpec(layers.length);
  g._pack(layers, n);
  return nCov;
}

function cov(n, fn){ const a = new Float32Array(n); for(let i = 0; i < n; i++) a[i] = fn(i); return a; }

//--- 1. every stack shape decodes to the right per-layer coverage --------------
const N = 16;
const STACKS = {
  'base + two painted': [
    { mode: 'base', materialIdx: 0 },
    { mode: 'paint', materialIdx: 1, coverage: cov(N, i => i / (N - 1)) },
    { mode: 'paint', materialIdx: 2, coverage: cov(N, i => 1 - i / (N - 1)) }
  ],
  'unpainted layers interleaved': [
    { mode: 'base', materialIdx: 0 },
    { mode: 'paint', materialIdx: 1, coverage: null },
    { mode: 'paint', materialIdx: 2, coverage: cov(N, i => (i % 4) / 3) },
    { mode: 'paint', materialIdx: 3, coverage: null },
    { mode: 'fill', materialIdx: 4 },
    { mode: 'paint', materialIdx: 5, coverage: cov(N, () => 0.5) }
  ],
  'all constant (no channels at all)': [
    { mode: 'base', materialIdx: 0 },
    { mode: 'fill', materialIdx: 1 },
    { mode: 'paint', materialIdx: 2, coverage: null }
  ],
  'deep stack, 12 layers': Array.from({length: 12}, (_, k) => (
    k === 0 ? { mode: 'base', materialIdx: 0 }
            : { mode: 'paint', materialIdx: k, coverage: (k % 3 === 0) ? null : cov(N, i => ((i + k) % 8) / 7) }
  )),
  'more than 4 painted (crosses a slice)': Array.from({length: 9}, (_, k) => (
    { mode: 'paint', materialIdx: k, coverage: cov(N, i => ((i * (k + 1)) % 11) / 10) }
  ))
};

for(const name in STACKS){
  const layers = STACKS[name];
  const g = makeGpu();
  pack(g, layers, N);

  let bad = null;
  for(let k = 0; k < layers.length && !bad; k++){
    for(let p = 0; p < N; p++){
      const got = decode(g, k, p, N), want = expectedCoverage(layers[k], p);
      if(got !== want){ bad = `layer ${k} texel ${p}: got ${got} want ${want}`; break; }
    }
  }
  ok(bad === null, `pack decodes to the right coverage: ${name}`, bad);
}

//--- 2. channels are allocated ONLY to painted layers --------------------------
//This is the whole point of the change: a stack of constants must consume no channels, and
//the array texture's depth (which drives the per-tile zero-fill and re-upload) follows.
for(const name in STACKS){
  const layers = STACKS[name];
  const g = makeGpu();
  const nCov = pack(g, layers, N);
  const wantCov = layers.filter(l => l.mode === 'paint' && l.coverage).length;
  ok(nCov === wantCov, `channel count equals the painted-layer count: ${name}`,
     `${nCov} vs ${wantCov}`);

  //and each painted layer got a distinct channel, each constant layer got none
  const seen = {};
  let dup = null, wrong = null;
  for(let k = 0; k < layers.length; k++){
    const slot = g._specBuf[(2 * g._specW + k) * 4 + 2];
    const isPaint = layers[k].mode === 'paint' && !!layers[k].coverage;
    if(isPaint !== (slot >= 0)) wrong = `layer ${k}: slot ${slot} for ${layers[k].mode}/${!!layers[k].coverage}`;
    if(slot >= 0){ if(seen[slot]) dup = `slot ${slot} reused`; seen[slot] = 1; }
  }
  ok(wrong === null, `only painted layers get a channel: ${name}`, wrong);
  ok(dup === null, `channels are unique: ${name}`, dup);
}
{
  const g = makeGpu();
  const nCov = pack(g, STACKS['all constant (no channels at all)'], N);
  ok(nCov === 0, 'an all-constant stack needs zero coverage channels', `nCov ${nCov}`);
}

//--- 3. the array-texture depth follows the channel count, not the stack size --
{
  const g = makeGpu();
  const deep = Array.from({length: 20}, (_, k) => (
    k < 2 ? { mode: 'paint', materialIdx: k, coverage: cov(N, () => 0.5) }
          : { mode: 'fill', materialIdx: k }
  ));
  g._assignCovSlots(deep);
  g._ensureInput(8, 8, 2);
  ok(g._inD === 1, '20-layer stack with 2 painted layers needs depth 1', `depth ${g._inD}`);

  const g2 = makeGpu();
  g2._ensureInput(8, 8, 9);
  ok(g2._inD === 3, '9 painted layers need depth 3', `depth ${g2._inD}`);

  const g3 = makeGpu();
  g3._ensureInput(8, 8, 0);
  ok(g3._inD === 1, 'zero painted layers still bind a 1-slice sampler', `depth ${g3._inD}`);
}

//--- 4. no stale coverage survives between tiles -------------------------------
//The buffers are reused across tiles, and channel ASSIGNMENT can change from tile to tile
//(a layer painted on tile A but not on tile B). So packing a second stack must leave no
//trace of the first — otherwise a tile would inherit its neighbour's coverage.
{
  const g = makeGpu();
  const hot = [
    { mode: 'base', materialIdx: 0 },
    { mode: 'paint', materialIdx: 1, coverage: cov(N, () => 1) },
    { mode: 'paint', materialIdx: 2, coverage: cov(N, () => 1) }
  ];
  //Same stack, but nothing painted on THIS tile — as happens when the camera moves away.
  const cold = [
    { mode: 'base', materialIdx: 0 },
    { mode: 'paint', materialIdx: 1, coverage: null },
    { mode: 'paint', materialIdx: 2, coverage: null }
  ];
  pack(g, hot, N);
  pack(g, cold, N);

  let bad = null;
  for(let k = 0; k < cold.length && !bad; k++){
    for(let p = 0; p < N; p++){
      const got = decode(g, k, p, N), want = expectedCoverage(cold[k], p);
      if(got !== want){ bad = `layer ${k} texel ${p}: got ${got} want ${want}`; break; }
    }
  }
  ok(bad === null, 'repacking leaves no stale coverage from the previous tile', bad);
}

//--- 5. the spec table still carries opacity and material, unshifted -----------
//Row 2 gained two fields; the two that were already there must not have moved.
{
  const layers = [
    { mode: 'base', materialIdx: 7, opacity: 0.25 },
    { mode: 'paint', materialIdx: 3, opacity: 0.5, coverage: cov(N, () => 1) },
    { mode: 'paint', materialIdx: -1, opacity: 1, coverage: cov(N, () => 1) }
  ];
  const g = makeGpu();
  pack(g, layers, N);
  const specW = g._specW;
  const row2 = k => g._specBuf.slice((2 * specW + k) * 4, (2 * specW + k) * 4 + 4);
  ok(row2(0)[0] === 0.25 && row2(1)[0] === 0.5, 'row2.x is still opacity');
  ok(row2(0)[1] === 7 && row2(1)[1] === 3, 'row2.y is still materialIdx');
  ok(row2(2)[1] === 255, 'a material-less layer is encoded as EMPTY_ID (255)');
  ok(row2(0)[2] === -1 && row2(0)[3] === 1, 'a base layer is constant coverage 1');
}

//--- 6. structural guard: the shader must decode what the packer encodes -------
//_pack writes row2.z/.w and the FRAG reads s2.z/.w. Nothing else couples them, and a
//mismatch would silently fold every layer at the wrong coverage.
{
  const src = C.readSrc('src/js/runtime/layers/SplatGPU.js');
  ok(/int covSlot = int\(s2\.z\);/.test(src),
     'fold FRAG reads the coverage channel from spec row2.z');
  ok(/covSlot >= 0 \? texelFetch\(u_cov, ivec3\(px, covSlot >> 2\), 0\)\[covSlot & 3\] : s2\.w/.test(src),
     'fold FRAG falls back to the row2.w constant when there is no channel');
  ok(/spec\[r2 \+ 2\] = slot;/.test(src), '_pack writes the channel into row2.z');
  ok(/_assignCovSlots/.test(src) && /this\._ensureInput\(w, h, nCov\)/.test(src),
     'foldTile sizes the coverage texture from the channel count, not the stack size');
}

console.log((failed ? '✗ ' : '✓ ') + 'check-gpu-pack: ' + passed + ' passed, ' + failed + ' failed');
if(failed) process.exit(1);
