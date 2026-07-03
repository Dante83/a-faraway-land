//check-thermal.js — interleaved thermal relaxation keeps banks below the rest angle,
//but before the flow-mask it also collapsed channel walls back INTO the channels,
//capping depth no matter the settings. Assert the flow-masked interleave retains most
//of the droplets-only channel depth.
const { loadEngine, makeTerrain, channelDepth, check, finish } = require('./common');

const Bake = loadEngine();
const n = 256;
const geom = { spacingWorld: 8, vScale: 200 };
const src = makeTerrain(n, 42);

function run(thermalRate){
  return Bake.run({
    grid: src, w: n, h: n, geom: geom,
    params: { strength: 3, seed: 1337, thermalRate: thermalRate }
  }).grid;
}

console.log('running droplets-only (thermalRate 0) vs full interleave …');
const dropletsOnly = channelDepth(src, run(0));
const interleaved  = channelDepth(src, run(0.5));   //engine divides by √strength internally
const retained = dropletsOnly > 0 ? interleaved / dropletsOnly : 0;
console.log(`channel depth: droplets-only=${dropletsOnly.toFixed(5)} interleaved=${interleaved.toFixed(5)} retained=${(retained * 100).toFixed(1)}%`);

check(dropletsOnly > 0, 'droplets-only run carves channels', `depth=${dropletsOnly.toFixed(5)}`);
check(retained >= 0.6, 'interleaved thermal retains ≥60% of droplets-only channel depth',
      `${(retained * 100).toFixed(1)}% (pre-fix baseline collapsed much further)`);

finish();
