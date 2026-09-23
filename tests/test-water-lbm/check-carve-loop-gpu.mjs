//check-carve-loop-gpu.mjs — WaterCarveLoop on island-sholes: does the carve hold the water the
//shallow-water pass ships?
//
//  node check-carve-loop-gpu.mjs         (needs the fixture; skips without it)
//  env: CROP_OUT=path.json  also writes a depth/delta/ground crop there (CROP=x0,z0,x1,z1 metres,
//       default the oval island)
//
//The fixture is a-faraway-project/island-sholes/survey/carve-loop (make_fixture.py): the 2048²
//ground and the world's intents. Its oval island is a dome with two sources on its flat cap, the
//case that shipped a 2-3 cm sheet a-water could not draw (2026-09-22). Two runs:
//  plain  the carve the editor made before the loop (no spring pools, no rounds)
//  loop   the default loop
//and the loop must hold the water: spill near 1x, and the oval's rivers deep enough to draw.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, fetchThree, evaluateInPage } from './gpu-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '../../../a-faraway-project/island-sholes/survey/carve-loop');
if(!fs.existsSync(path.join(DATA, 'ground2048.f32'))){
  console.log('skip: no island-sholes carve-loop fixture at ' + DATA + ' (run make_fixture.py there)');
  process.exit(0);
}

let failures = 0;
const check = (name, ok, detail) => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  (' + detail + ')' : ''));
  if(!ok) failures++;
};
const show = (name, r) => {
  console.log(`\n${name}: ${(r.ms / 1000).toFixed(1)} s, best round ${r.best + 1}, cut ${r.maxCutM} m / raise ${r.maxRaiseM} m`);
  for(const l of r.logs) console.log('   ' + l);
  for(const k of ['oval', 'long', 'steep']) console.log(`   ${k.padEnd(5)} ${JSON.stringify(r[k])}`);
};

const { server, port } = await serve({ '/data': DATA });
try {
  await fetchThree();
  const url = `http://127.0.0.1:${port}/tests/test-water-lbm/gpu-carve-loop-page.html`;
  const plain = (await evaluateInPage(url, 'window.runLoop({ params: { carveIterations: 0, carveSourcePool: false } })',
                                      { timeout: 1800000 })).value;
  show('plain carve', plain);
  const crop = process.env.CROP_OUT ? 'crop: [' + (process.env.CROP || '1550,2350,2050,2800') + ']' : '';
  const loop = (await evaluateInPage(url, `window.runLoop({${crop}})`, { timeout: 3600000 })).value;
  if(process.env.VERBOSE) for(const r of loop.rounds) console.log('   round ' + (r.round + 1) + ' top branches ' + JSON.stringify(r.top));
  show('carve loop', loop);
  if(process.env.CROP_OUT && loop.crop) fs.writeFileSync(process.env.CROP_OUT, JSON.stringify(loop.crop));
  console.log('');

  const spill = r => r.rounds[r.best].spill;
  //Water under WaterFVBake.shipMinDepthM (3 cm) ships dry and is not counted, so the plain carve
  //reads ~1.9x here, down from the 4.65x of every film (2026-09-22).
  check('the plain carve still spills (the fixture still shows the bug)', spill(plain) > 1.5, spill(plain) + 'x');
  check('the loop holds the shallow water near its channels', spill(loop) <= 1.5, spill(plain) + 'x -> ' + spill(loop) + 'x');
  check('the oval island\'s rivers run deep enough to draw', loop.oval.median >= 0.10 && loop.oval.under3cm <= 0.10,
        `median ${plain.oval.median} -> ${loop.oval.median} m, under 3 cm ${plain.oval.under3cm} -> ${loop.oval.under3cm}`);
  check('the other islands do not get worse', loop.long.under3cm <= plain.long.under3cm + 0.02 &&
        loop.steep.under3cm <= plain.steep.under3cm + 0.02,
        `under 3 cm: long ${plain.long.under3cm} -> ${loop.long.under3cm}, steep ${plain.steep.under3cm} -> ${loop.steep.under3cm}`);
  check('walls and pools stay inside the bank cap', loop.maxRaiseM <= 3.0 + 1e-3, loop.maxRaiseM + ' m');
  check('the water stays inside its solved domains', (loop.touchedEdge || []).every(e => e <= 8),
        (loop.touchedEdge || []).join('+') + ' edge cells');
} finally {
  server.close();
}
if(failures){ console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nthe carve holds the water');
