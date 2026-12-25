//check-array-target — a TileTextureArray must hold the pixels it was asked for.
//
//⚠⚠ WebGLArrayRenderTarget DISCARDS THE TEXTURE OPTIONS. Its constructor replaces
//this.texture with a fresh DataArrayTexture carrying RGBAFormat/UnsignedByteType/Nearest,
//throwing away the format, type and filters the options named. Nothing warns, and the target
//renders correctly into the wrong format — a float heightmap comes back as 256 quantized,
//point-sampled levels, which on screen is smooth terrain turned into contour plateaus with
//cliffs between them.
//
//That cannot be caught by reading the source or by a node suite. It needs a GPU and a
//readback, which is what array-target-page.html does.
//
//Run: node tests/test-sampler-budget/check-array-target.mjs
import { evaluateInPage, serve, fetchThree } from '../test-water-lbm/gpu-harness.mjs';

await fetchThree();
const { server, port } = await serve();
const expr = `(async () => {
  for (let i = 0; i < 600; i++) { if (window.__done) break; await new Promise(r => setTimeout(r, 100)); }
  return window.__result || {errors: ['page never finished'], cases: []};
})()`;
const { value, logs } = await evaluateInPage(
  'http://127.0.0.1:' + port + '/tests/test-sampler-budget/array-target-page.html', expr,
  { timeout: 180000 });
server.close();

let passed = 0, failed = 0;
function ok(cond, msg, detail){
  if (cond) { passed++; console.log('[ ok ] ' + msg); }
  else { failed++; console.log('[FAIL] ' + msg + (detail != null ? ' — ' + detail : '')); }
}

if (!value || !value.cases) {
  console.log('[FAIL] no result from the page');
  console.log(logs.slice(-15).join('\n'));
  process.exit(1);
}
for (const e of value.errors || []) { failed++; console.log('[FAIL] ' + e.slice(0, 2000)); }

console.log('extensions: OES_texture_float_linear=' + value.floatLinear
          + ' EXT_color_buffer_float=' + value.colorBufferFloat);

for (const c of value.cases) {
  ok(c.blitted === true, c.name + ': the blit ran');
  ok(c.type === c.wantType, c.name + ': type survived the constructor',
     'got ' + c.type + ', wanted ' + c.wantType);
  ok(c.format === c.wantFormat, c.name + ': format survived the constructor',
     'got ' + c.format + ', wanted ' + c.wantFormat);
  ok(c.minFilter === c.wantFilter, c.name + ': filter survived the constructor',
     'got ' + c.minFilter + ', wanted ' + c.wantFilter);
  if (c.otherBad !== undefined) {
    //Reading layers in the opposite order to the writes: fails if the layer argument is
    //trusted instead of binding.
    ok(c.otherBad === 0, c.name + ': a second layer reads back its OWN contents',
       c.otherBad + ' texels differ');
  }
  if (c.maxErr !== undefined) {
    //THE ONE THAT MATTERS: exact, not "close". A height that is close is a height that
    //terraces.
    ok(c.maxErr === 0, c.name + ': every height round-trips EXACTLY', 'maxErr ' + c.maxErr);
    ok(c.distinctCount === c.wantDistinct,
       c.name + ': all ' + c.wantDistinct + ' distinct heights survive',
       'got ' + c.distinctCount + ' — ' + (c.distinctCount <= 256 ? 'that is 8-bit quantization' : ''));
  }
  if (c.badBytes !== undefined) {
    ok(c.badBytes === 0, c.name + ': every material id byte round-trips',
       c.badBytes + ' bytes differ');
    ok(c.emptyOk === true, c.name + ': the reserved empty layer clears to 255 (all slots empty)',
       'first byte ' + c.emptySample);
  }
}

for (const c of value.director || []) ok(c.ok, 'director: ' + c.what, 'got ' + c.got);
ok((value.director || []).length > 0, 'the director built its arrays');

console.log('');
console.log(failed ? ('✗ check-array-target: ' + passed + ' passed, ' + failed + ' failed')
                   : ('✓ check-array-target: ' + passed + ' passed, 0 failed'));
process.exit(failed ? 1 : 0);
