//check-fv-bake.mjs — the editor's shallow-water pass (WaterFVBake) over hero-creek's real D8
//export: the same arrays, units and intents layer-bridge.js hands it.
//
//  node check-fv-bake.mjs          (needs hero-creek's survey exports; skips without them)
//
//It guards the CONTRACT, not the physics (check-physics.js owns that): D8's fields come back
//in D8's units, still bodies stay still, drained cells are cleaned up, the sea is untouched,
//and the water still runs from the sources to the coast.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, fetchThree, evaluateInPage } from './gpu-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '../../../a-faraway-project/hero-creek/survey/out');
if(!fs.existsSync(path.join(DATA, 'd8.depth.f32'))){
  console.log('skip: no hero-creek survey export at ' + DATA);
  process.exit(0);
}

let failures = 0;
const check = (name, ok, detail) => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  (' + detail + ')' : ''));
  if(!ok) failures++;
};

const { server, port } = await serve({ '/data': DATA });
try {
  await fetchThree();
  const url = `http://127.0.0.1:${port}/tests/test-water-lbm/gpu-bake-page.html`;

  //1. the flag is the switch: no flag, no pass.
  const off = await evaluateInPage(url, 'window.runBake({ lbm: false })', { timeout: 300000 });
  check('without settings.water.params.lbm the pass declines', off.value.stats === null);

  //hero-creek's one D8 fall, world -> cells (1 m, texel centres), as the editor hands it in.
  const map = JSON.parse(fs.readFileSync(path.resolve(DATA, '../../map.json'), 'utf8'));
  const d8Falls = map.simulation.waterfalls.map(f => ({ cx0: f.top[0] - 0.5, cy0: f.top[2] - 0.5, cx1: f.bottom[0] - 0.5, cy1: f.bottom[2] - 0.5,
                                                       h0: (f.top[1] + 20) / 200, h1: (f.bottom[1] + 20) / 200,
                                                       widthM: f.width, dischargeM3s: f.discharge, dropM: f.drop }));
  const r = (await evaluateInPage(url, 'window.runBake(' + JSON.stringify({ waterfalls: d8Falls }) + ')', { timeout: 1800000 })).value;
  const s = r.stats;
  if(!s) throw new Error('the pass returned no stats with the flag on');
  console.log(`\n${s.boxes.length} domain(s), ${s.wetBefore} -> ${s.wetAfter} wet cells, spill ${s.spillRatio}x, ${(s.ms / 1000).toFixed(1)} s`);
  for(const b of s.boxes) console.log(`   box ${JSON.stringify(b.box)} ${b.cells} cells, ${b.steps} steps, ${b.time} s, converged ${b.converged}, edge ${b.touchedEdge}, sources ${JSON.stringify(b.sources)}`);
  console.log('');

  check('it solves the creek as one connected domain, not the whole map', s.boxes.length >= 1 && s.boxes[0].cells < 1024 * 1024, s.boxes.map(b => b.cells).join('+') + ' cells');
  check('levels come back in D8 units, normalised 0..1', r.bad.level === 0, r.bad.level + ' out of range');
  check('depths stay physical', r.bad.depth === 0, r.bad.depth + ' bad');
  check('types stay in WaterSolve\'s codes', r.bad.type === 0, r.bad.type + ' bad');
  check('energy stays 0..1', r.bad.energy === 0, r.bad.energy + ' bad');
  check('the held sea carries no velocity at all', r.bad.oceanMoving === 0, r.bad.oceanMoving + ' ocean cells carry velocity');
  check('spill onto dry ground is not typed as sea', r.bad.spillTypedSea === 0, r.bad.spillTypedSea + ' newly wet cells typed ocean');
  check('drained cells are cleaned, not left with a surface', r.bad.staleWet === 0, r.bad.staleWet + ' dry cells still carry a level');
  check('the sea is held, not simulated', r.oceanUntouched.unchanged === r.oceanUntouched.cells,
        r.oceanUntouched.unchanged + ' / ' + r.oceanUntouched.cells + ' unchanged');
  check('the pond rises off its sill', r.pond > r.pondBefore + 0.3 && r.pond < r.pondBefore + 1.5,
        r.pondBefore.toFixed(2) + ' -> ' + r.pond.toFixed(2) + ' m');
  check('water still reaches the coast at sea level', typeof r.coast === 'number' && Math.abs(r.coast) < 0.05,
        typeof r.coast === 'number' ? r.coast.toFixed(3) + ' m' : 'DRY');
  //NaN crosses JSON as null, so "is it wet" has to test for a finite number, not v === v.
  const num = v => typeof v === 'number' && isFinite(v);
  check('the creek runs the whole way down', [r.confluence, r.mainOutlet, r.fall].every(num),
        [r.confluence, r.mainOutlet, r.fall].map(v => (num(v) ? v.toFixed(2) : 'DRY')).join(' / '));
  //D8 stamps a pond's BODY down its outlet channel, so "still because D8 called it a lake"
  //shipped the main outlet as 1.16 m of water at 0.000 m/s — and the pond's outflow split, the
  //number this solver exists to fix, came out of the export as D8's 0/100 all over again.
  check('a moving body ships its current', r.pondSpeed > 0.2 && r.mainOutletSpeed > 0.2 && r.sideOutletSpeed > 0.2,
        'pond ' + r.pondSpeed.toFixed(2) + ', outlets ' + r.mainOutletSpeed.toFixed(2) + '/' + r.sideOutletSpeed.toFixed(2) + ' m/s');
  check('and stays the body D8 found, so map.json\'s bodies still describe it',
        r.wasLakeNowRiver === 0 && r.lakeCells > 1000, r.lakeCells + ' lake cells, ' + r.wasLakeNowRiver + ' retyped');
  check('D8\'s falls come back first and untouched', r.waterfalls && JSON.stringify(r.waterfalls.slice(0, d8Falls.length)) === JSON.stringify(d8Falls));
  check('no fall is added where D8 already has every one', s.fallsAdded === 0 && r.waterfalls.length === d8Falls.length,
        s.fallsAdded + ' added: ' + JSON.stringify(r.waterfalls.slice(d8Falls.length)));
  check('it reports progress while it runs', r.progressTicks > 5 && r.lastPhase === 'shallow water', r.progressTicks + ' ticks');
  check('nothing was clipped negative', s.boxes.every(b => b.clipped < 1e-6));
  //A flow that reaches its box rim pours out of the world and leaves a straight cutoff there.
  check('the water stayed inside its solved domain', s.boxes.every(b => b.touchedEdge <= 8),
        s.boxes.map(b => b.touchedEdge).join('+') + ' edge cells');
} finally {
  server.close();
}
if(failures){ console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nthe bake pass holds its contract');
