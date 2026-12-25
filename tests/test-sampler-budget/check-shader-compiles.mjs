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

//THE BUDGET: 16 a stage, which is what Windows gives (Direct3D 11, through ANGLE). And 16 for both
//stages together: past that three warns on every draw. LIMIT is not the device's own number.
const LIMIT = 16;
const check = (c, m) => { if (!c) failed++; console.log((c ? '[ ok ] ' : '[FAIL] ') + m); };
const rows = value.programs.filter(p => p.units > 0)
                           .sort((a, b) => b.units - a.units);
for (const p of rows) {
  console.log((p.linked ? '[ ok ] ' : '[LINK] ') + String(p.units).padStart(3)
            + ' samplers   ' + (p.tag ? '[' + p.tag + '] ' : '') + p.names.join(' '));
  if (!p.linked) failed++;
  if (p.frag.length > LIMIT || p.vert.length > LIMIT || p.units > LIMIT)
    check(false, 'over budget: ' + p.frag.length + ' fragment, ' + p.vert.length + ' vertex, ' + p.units + ' together; the limit is ' + LIMIT);
}
console.log('');
const worst = rows.filter(p => p.tag === 'worst case');
check(worst.some(p => p.names.includes('u_lightArray') && p.names.includes('spotShadowMap') && p.names.includes('starryCloudSkyMap')),
      'the worst case holds the lit ground with a torch and clouds');
check(worst.some(p => p.names.includes('emissiveMap') && p.names.includes('spotShadowMap') && p.names.includes('u_alandGndTex')),
      '...and an object with every map');
check(!worst.some(p => p.names.includes('ltc_1') || (p.names.includes('envMap') && p.units > 1)),
      "...whose sky and area-light tables come out of the field atlas");
const lit = rows.find(p => !p.tag && p.names.includes('u_lightArray'));
check(lit && lit.units === value.samplersUsed, 'TerrainMaterial.SAMPLERS_USED (' + value.samplersUsed + ') is what the lit ground links with');
for (const b of value.budget || []) check(b.ok, b.what);
check((value.budget || []).length > 0, 'the light budget was exercised');

console.log('');
if (value.waterLight) console.log('WaterLightField bake readback (water / land): ' +
                                 value.waterLight.water.toFixed(3) + ' / ' + value.waterLight.land.toFixed(3));
console.log('ObjectMaterial glslVersion after adopt(): ' + (value.objectGlslVersion || '(not built)'));
console.log('device MAX_TEXTURE_IMAGE_UNITS: ' + value.limit + ' (reported to three as 16)'
          + '; worst variant here: ' + (rows.length ? rows[0].units : 0));
console.log(failed ? '[FAIL] ' + failed + ' problem(s)' : '[ ok ] terrain GLSL compiles and links');
process.exit(failed ? 1 : 0);
