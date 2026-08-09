//check-splat-mrt-readback — each splat half must read back its OWN MRT attachment.
//
//WHY. The four halves (weights 0-3, weights 4-7, ids 0-3, ids 4-7) share ONE render target
//with four colour attachments — that is what makes a weight and the id it belongs to
//physically impossible to get out of step. At save time each half has to be pulled back
//separately, and "which attachment" is the only thing distinguishing the four calls.
//
//three.js grew an 8th `textureIndex` parameter on readRenderTargetPixels for exactly this.
//The three bundled with A-Frame 1.7.0 — the version the editor and every dist build load —
//still has the SEVEN-parameter signature, and JavaScript silently discards extra arguments.
//So the call succeeded, warned about nothing, and handed back ATTACHMENT 0 four times.
//
//Measured on greenfield: all 64 authored lod-0 tiles exported four BYTE-IDENTICAL files,
//each holding a perfectly valid weights half. Nothing was corrupt — it was the wrong half,
//three times over — so every texel read material id 255 (empty) at weight 0 and the ground
//drew its flat fallback colour. That is the SAME visible symptom as the premultiplied-canvas
//bug guarded by check-splat-export-encoder.js, from an unrelated cause, which is why both
//checks exist: "all four halves identical" has now had two independent origins.
//
//This drives the real readSplatBytes against a fake renderer whose readRenderTargetPixels
//takes seven parameters, exactly like the shipped one. A version that leans on the 8th
//argument fails here.
//
//Run: node tests/test-splat-index/check-splat-mrt-readback.js   (exit 0 = all pass)

const C = require('./common.js');
const { ok, eqArr, done, loadALand } = C;

const ALand = loadALand(['src/js/runtime/layers/SplatGPU.js']);
const SplatGPU = ALand.runtime.layers.SplatGPU;
ok(!!SplatGPU && !!SplatGPU.prototype.readSplatBytes, 'SplatGPU.readSplatBytes exists');

//--- a framebuffer with four distinguishable attachments --------------------------------
//Attachment k is filled with the constant byte (10 + k), so a mixed-up read is unmistakable
//and names the attachment it actually came from.
const W = 4, H = 4, N = W * H * 4;
function attachment(k){ return new Uint8Array(N).fill(10 + k); }

//The seven-parameter renderer. Note there is no textureIndex: passing one is a no-op, which
//is the whole point. It always serves whatever readBuffer currently selects.
function makeRenderer(opts){
  opts = opts || {};
  const state = { readBufferIndex: 0, current: null, setCalls: [], restoredTo: null };
  const gl = {
    COLOR_ATTACHMENT0: 0x8CE0,
    RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
    readBuffer: function(mode){
      if(state.current === null) throw new Error('readBuffer with no framebuffer bound');
      state.readBufferIndex = mode - gl.COLOR_ATTACHMENT0;
    },
    readPixels: function(x, y, w, h, fmt, type, dst){
      if(state.current === null) throw new Error('readPixels with no framebuffer bound');
      dst.set(attachment(state.readBufferIndex).subarray(0, w * h * 4));
    }
  };
  if(opts.noReadBuffer) delete gl.readBuffer;

  const renderer = {
    getContext: function(){ return opts.noContext ? null : gl; },
    getRenderTarget: function(){ return state.current; },
    setRenderTarget: function(rt){ state.setCalls.push(rt); state.current = rt || null; },
    //SEVEN parameters, like A-Frame 1.7.0's.
    readRenderTargetPixels: function(rt, x, y, w, h, dst, cubeFace){
      dst.set(attachment(0).subarray(0, w * h * 4));
    }
  };
  return { renderer, gl, state };
}

const rt = { width: W, height: H, textures: [0, 1, 2, 3] };
function half(i){ return { width: W, height: H, data: null, _splatRT: rt, _splatRTIndex: i }; }

//--- 1. each half comes back from its own attachment --------------------------------------
{
  const { renderer } = makeRenderer();
  const gpu = Object.create(SplatGPU.prototype);
  gpu.renderer = renderer;
  const names = ['splat (weights 0-3)', 'splat2 (weights 4-7)', 'idx (ids 0-3)', 'idx2 (ids 4-7)'];
  const got = [];
  for(let k = 0; k < 4; k++){
    const t = half(k);
    const bytes = gpu.readSplatBytes(t);
    got.push(bytes[0]);
    ok(bytes === t.data, names[k] + ' — result is stashed on tile.data');
    eqArr(bytes.slice(0, 4), attachment(k).slice(0, 4),
      names[k] + ' reads COLOR_ATTACHMENT' + k);
  }
  //Stated separately because THIS is the shape the bug had: not wrong values, but four
  //identical ones. A per-half assertion alone could still pass a stub that got lucky.
  ok(new Set(got).size === 4,
    'the four halves differ from each other — the exported files cannot all be attachment 0' +
    ' (got [' + got.join(',') + '])');
}

//--- 2. the bound target is restored ------------------------------------------------------
//The fold and the patch bindings outlive this call; leaving the RT bound (or readBuffer
//pointing at attachment 3) would corrupt whatever renders next.
{
  const { renderer, gl, state } = makeRenderer();
  const gpu = Object.create(SplatGPU.prototype);
  gpu.renderer = renderer;
  gpu.readSplatBytes(half(2));
  ok(state.current === null, 'the previous render target is restored (was null → null)');
  ok(state.readBufferIndex === 0, 'readBuffer is left pointing at COLOR_ATTACHMENT0');

  const other = { width: W, height: H, textures: [0, 1, 2, 3] };
  renderer.setRenderTarget(other);
  gpu.readSplatBytes(half(3));
  ok(state.current === other, '...and a non-null previous target is restored too');
}

//--- 3. attachment 0 needs no special path ------------------------------------------------
{
  const { renderer, state } = makeRenderer();
  const gpu = Object.create(SplatGPU.prototype);
  gpu.renderer = renderer;
  gpu.readSplatBytes(half(0));
  ok(state.setCalls.length === 0,
    'half 0 goes straight through readRenderTargetPixels — no bind/unbind for the common case');
}

//--- 4. a missing index is not silently "half 0" for the id halves -------------------------
//_ensureQuadRT sets _splatRTIndex on every half it claims; a tile without one is a tile that
//never went through the fold, and defaulting it to 0 is what made the failure invisible.
//The default stays (it is right for the weights half) but must not be reachable via undefined
//on a real folded tile — so this just pins the documented behaviour rather than asserting a
//throw the code does not do.
{
  const { renderer } = makeRenderer();
  const gpu = Object.create(SplatGPU.prototype);
  gpu.renderer = renderer;
  const t = { width: W, height: H, data: null, _splatRT: rt };
  eqArr(gpu.readSplatBytes(t).slice(0, 4), attachment(0).slice(0, 4),
    'a tile with no _splatRTIndex still reads attachment 0 (documented default)');
}

//--- 5. no render target, no renderer → null, not a throw ----------------------------------
{
  const { renderer } = makeRenderer();
  const gpu = Object.create(SplatGPU.prototype);
  gpu.renderer = renderer;
  ok(gpu.readSplatBytes({ width: W, height: H, _splatRT: null }) === null,
    'a tile with no render target returns null (headless/CPU-fold path)');
  const gpu2 = Object.create(SplatGPU.prototype);
  gpu2.renderer = null;
  ok(gpu2.readSplatBytes(half(1)) === null, 'no renderer returns null');
}

//--- 6. no WebGL2 readBuffer and no 8-arg reader → LOUD -----------------------------------
//The one thing worse than failing here is succeeding with the wrong bytes.
{
  const { renderer } = makeRenderer({ noReadBuffer: true });
  const gpu = Object.create(SplatGPU.prototype);
  gpu.renderer = renderer;
  let threw = null;
  try { gpu.readSplatBytes(half(2)); } catch(e){ threw = e; }
  ok(threw !== null && /attachment 2/.test(threw.message),
    'without readBuffer or an 8-arg reader it THROWS naming the attachment, rather than ' +
    'returning attachment 0 — the silent version of this shipped four identical tiles');
}

//--- 7. a modern three (8-param reader) is still used if that is all there is --------------
{
  const { renderer } = makeRenderer({ noReadBuffer: true });
  renderer.readRenderTargetPixels = function(rt_, x, y, w, h, dst, cubeFace, textureIndex){
    dst.set(attachment(textureIndex || 0).subarray(0, w * h * 4));
  };
  const gpu = Object.create(SplatGPU.prototype);
  gpu.renderer = renderer;
  eqArr(gpu.readSplatBytes(half(3)).slice(0, 4), attachment(3).slice(0, 4),
    'on a three.js whose readRenderTargetPixels takes textureIndex, that path works too');
}

done('check-splat-mrt-readback');
