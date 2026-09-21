//check-budget.mjs — how many texture units does each compiled program actually need?
//
//WebGL2 only guarantees MAX_TEXTURE_IMAGE_UNITS >= 16, and a program that wants more than a
//device offers DOES NOT LINK. There is no degraded path and no warning: the terrain simply
//never appears. This is the gate that makes that failure loud, and it has to run in a real
//browser against a real world because the number cannot be read off the GLSL --
//TerrainMaterial compiles three programs from one .frag, and three's `lights: true` adds
//shadow and LTC samplers that appear nowhere in our source.
//
//It drives the EDITOR, not a synthetic page, for the same reason: the programs that exist
//are the ones a world caused to be compiled.
//
//Run:  tests/test-sampler-budget/run.sh [project] [--floor N]
//      SWIFTSHADER=1 tests/test-sampler-budget/run.sh    (force the software rasterizer)
import { evaluateInPage } from '../test-water-lbm/gpu-harness.mjs';

const args = process.argv.slice(2);
const url = args[0];
const floorIdx = args.indexOf('--floor');
const FLOOR = floorIdx >= 0 ? Number(args[floorIdx + 1]) : 16;

//⚠ WAIT FOR PROGRAMS, NOT FOR LOAD. three compiles lazily, so renderer.info.programs is
//empty until something has actually been drawn, and a-land streams its first tiles
//asynchronously on top of that. Poll for the first program, then keep waiting: the
//terrain material is not the first thing compiled, and the caster/capture twins arrive
//later still.
const expr = `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let scene = null;
  for (let i = 0; i < 300; i++) {
    scene = document.querySelector('a-scene');
    if (scene && scene.renderer && scene.renderer.info.programs && scene.renderer.info.programs.length) break;
    await sleep(200);
  }
  if (!scene || !scene.renderer) return {error: 'no renderer', body: document.body.innerText.slice(0, 400)};
  await sleep(12000);
  const rep = ALand.debug.textureUnits(scene.renderer);
  if (!rep) return {error: 'no programs'};
  return {limits: rep.limits, worst: rep.worst,
          rows: rep.programs.map(p => ({units: p.units, name: p.name, linked: p.linked,
                                        samplers: p.samplers}))};
})()`;

const { value, logs } = await evaluateInPage(url, expr, { timeout: 420000 });

if (!value || value.error) {
  console.log('[FAIL] ' + ((value && value.error) || 'no result'));
  if (value && value.body) console.log(value.body);
  console.log(logs.slice(-15).join('\n'));
  process.exit(1);
}

console.log('device limits: fragment=' + value.limits.fragment
          + ' vertex=' + value.limits.vertex
          + ' combined=' + value.limits.combined
          + '   (WebGL2 guarantees 16 / 16 / 32)');
console.log('');

//Programs compile once per variant but three keeps one entry each; collapse identical
//(name, units) pairs so the table reads as variants rather than as instances.
const seen = new Set();
const rows = value.rows.filter(r => {
  const k = r.name + '|' + r.units;
  if (seen.has(k)) return false;
  seen.add(k); return true;
});

let failed = 0;
for (const r of rows) {
  const over = r.units > FLOOR;
  if (over || !r.linked) failed++;
  console.log((over ? '[OVER]' : r.linked ? '[ ok ]' : '[LINK]')
            + ' ' + String(r.units).padStart(3) + ' units  ' + (r.name || '(unnamed)'));
  if (r.units >= 8) console.log('        ' + r.samplers.join(' '));
}

console.log('');
console.log('worst program: ' + value.worst + ' units; budget floor is ' + FLOOR);
if (failed) {
  console.log('[FAIL] ' + failed + ' program(s) would not link on a ' + FLOOR + '-unit device');
  process.exit(1);
}
console.log('[ ok ] every program fits in ' + FLOOR + ' texture units');
process.exit(0);
