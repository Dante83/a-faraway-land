//check-shader-compiles — the terrain GLSL must compile and link, in every variant.
//
//Runs compile-page.html (see its banner for why it bypasses the generated shaders.js) in
//headless Chrome and reports three's shader errors verbatim. This is the fast gate: it
//catches a typo or a type error in seconds, where the real editor takes minutes and needs
//a regen first.
//
//Run: node tests/test-sampler-budget/check-shader-compiles.mjs
import { evaluateInPage, serve, fetchThree } from '../test-water-lbm/gpu-harness.mjs';

await fetchThree();                        //cached after the first run
const { server, port } = await serve();

const expr = `(async () => {
  for (let i = 0; i < 600; i++) {
    if (window.__done) break;
    await new Promise(r => setTimeout(r, 100));
  }
  return window.__result || {errors: ['page never finished'], programs: []};
})()`;

const { value, logs } = await evaluateInPage(
  'http://127.0.0.1:' + port + '/tests/test-sampler-budget/compile-page.html', expr,
  { timeout: 180000 });
server.close();

let failed = 0;
if (!value || !value.programs) {
  console.log('[FAIL] no result from the page');
  console.log(logs.slice(-20).join('\n'));
  process.exit(1);
}

for (const e of value.errors || []) {
  failed++;
  console.log('[FAIL] ' + e.slice(0, 4000));
}

const rows = value.programs.filter(p => p.units > 0)
                           .sort((a, b) => b.units - a.units);
for (const p of rows) {
  console.log((p.linked ? '[ ok ] ' : '[LINK] ') + String(p.units).padStart(3)
            + ' samplers   ' + (p.tag ? '[' + p.tag + '] ' : '') + p.names.join(' '));
  if (!p.linked) failed++;
}

console.log('');
if (value.waterLight) console.log('WaterLightField bake readback (water / land): ' +
                                 value.waterLight.water.toFixed(3) + ' / ' + value.waterLight.land.toFixed(3));
console.log('ObjectMaterial glslVersion after adopt(): ' + (value.objectGlslVersion || '(not built)'));
console.log('device MAX_TEXTURE_IMAGE_UNITS: ' + value.limit
          + '; worst variant here: ' + (rows.length ? rows[0].units : 0));
console.log(failed ? '[FAIL] ' + failed + ' problem(s)' : '[ ok ] terrain GLSL compiles and links');
process.exit(failed ? 1 : 0);
