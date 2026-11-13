//check-buoyancy.js — core/buoyancy: what "Is buoyant" means, and the preview's copy of
//a-water's rigid solver.
//
//The preview solver is a REDUCED COPY of buoyant.js's rigid path, so the claims worth pinning are
//the physical ones a viewer would notice if the copy drifted: a body settles with ρ/1.025 of its
//box under water (the number the tab prints), a tipped hull rights itself, and anything denser
//than the sea goes down. Plus the config contract: defaults from the model's bounds at import
//scale, Z-up swapping Y/Z, and the attribute string a-water receives.
const path = require('path');
global.ALand = {core: {}, runtime: {}};
require(path.resolve(__dirname, '../../src/js/core/buoyancy.js'));
const BU = ALand.core.buoyancy;

let fails = 0, passes = 0;
function ok(cond, msg){ if(cond){ passes++; console.log('  ✓ ' + msg); } else { fails++; console.log('  ✗ ' + msg); } }
function near(a, b, eps){ return Math.abs(a - b) <= eps; }

console.log('config');
{
  const r = BU.resolve({buoyant: true, scale: 2}, {x: 3, y: 1, z: 1.5});
  ok(near(r.size[0], 6, 1e-9) && near(r.size[1], 2, 1e-9) && near(r.size[2], 3, 1e-9),
     'default box = model bounds × import scale (' + r.size.join(' × ') + ')');
  ok(r.offset.join() === '0,0,0', 'default box is centred on the model bounds');
  ok(r.density === BU.DEFAULT_DENSITY, 'default density is ' + BU.DEFAULT_DENSITY + ' kg/L');
  const z = BU.resolve({upAxis: 'z'}, {x: 3, y: 1, z: 1.5});
  ok(near(z.size[1], 1.5, 1e-9) && near(z.size[2], 1, 1e-9), 'Z-up asset swaps its Y and Z extents');
  const kept = BU.resolve({scale: 5, buoyancy: {size: [1, 2, 3], offset: [0, 0.5, 0], density: 0.75}}, {x: 9, y: 9, z: 9});
  ok(kept.size.join() === '1,2,3' && kept.offset[1] === 0.5 && kept.density === 0.75,
     'an authored box is used as-is (not re-scaled by import scale)');
  const stamped = BU.resolve({scale: 0.4, buoyancy: {size: [10, 4, 30], offset: [0, -1, 2], density: 0.3, scale: 1}}, {x: 9, y: 9, z: 9});
  ok(near(stamped.size[0], 4, 1e-9) && near(stamped.size[1], 1.6, 1e-9) && near(stamped.size[2], 12, 1e-9) &&
     near(stamped.offset[1], -0.4, 1e-9) && near(stamped.offset[2], 0.8, 1e-9) && stamped.density === 0.3,
     'a box authored at scale 1 shrinks with the model to scale 0.4 (' + stamped.size.join(' × ') + ')');
  ok(stamped.scale === 0.4, 'resolve stamps the current import scale, so a re-saved box stays glued');
  const resaved = BU.resolve({scale: 0.4, buoyancy: stamped}, {x: 9, y: 9, z: 9});
  ok(resaved.size.join() === stamped.size.join() && resaved.offset.join() === stamped.offset.join(),
     'resolving a resolved box at the same scale changes nothing');
  ok(BU.resolve({scale: 2}, {x: 1, y: 1, z: 1}).scale === 2, 'the default box is stamped too');
  const tiny = BU.resolve({buoyancy: {size: [0, -1, 0.01]}}, null);
  ok(tiny.size.every(v => v >= BU.MIN_SIZE_M), 'box extents are clamped to ' + BU.MIN_SIZE_M + ' m');
  ok(near(BU.submergedFraction(0.5125), 0.5, 1e-9), 'submerged fraction = ρ / 1.025');
  const attr = BU.buoyantAttr({size: [2, 1, 4], density: 1.025}, [1, 2, 0.5]);
  ok(/size: 2\.0000 2\.0000 2\.0000/.test(attr) && /density: 1\.0000/.test(attr),
     'buoyant attr carries the instance-scaled box and density relative to water: "' + attr + '"');
}

//Run a body in calm water (surface at y = 0) to rest.
function settle(size, rho, y0, steps, q){
  const b = BU.createBody(size, rho, y0);
  if(q) b.q = q.slice();
  for(let i = 0; i < (steps || 3000); i++) BU.step(b, () => 0, 1 / 60);
  return b;
}

console.log('preview solver — calm water');
for(const rho of [0.24, 0.5, 0.75, 0.92]){
  const h = 1.2;
  const b = settle([3, h, 1.5], rho, 2);              //dropped from above the water
  const under = (h * 0.5 - b.y) / h;                   //fraction of the box below y = 0
  ok(near(under, rho / 1.025, 0.01),
     'ρ ' + rho + ' kg/L settles ' + (under * 100).toFixed(1) + '% under (tab says ~' + Math.round(rho / 1.025 * 100) + '%)');
}
{
  const b = settle([1, 1, 1], 7.8, 0, 600);
  ok(b.y < -3, 'steel sinks (centre at ' + b.y.toFixed(1) + ' m after 10 s)');
  const tip = 0.3;                                     //~34° roll about Z, past the 25° clamp
  const t = settle([4, 1, 1.6], 0.5, 0, 1200, [0, 0, Math.sin(tip / 2), Math.cos(tip / 2)]);
  const ang = 2 * Math.acos(Math.min(1, Math.abs(t.q[3]))) * 180 / Math.PI;
  ok(ang < 1.0, 'a rolled hull rights itself (' + ang.toFixed(2) + '° left after 20 s)');
}

console.log('preview sea');
{
  const calm = BU.windSea(0);
  ok(calm.comps.length === 0, 'no wind, no waves');
  const s8 = BU.windSea(8), s20 = BU.windSea(20);
  ok(s8.hs > 0.5 && s8.hs < 2.0, '8 m/s: Hs ' + s8.hs.toFixed(2) + ' m, Tp ' + s8.tp.toFixed(1) + ' s');
  ok(s20.hs > s8.hs && s20.tp > s8.tp, 'more wind, bigger and longer sea (20 m/s: Hs ' + s20.hs.toFixed(2) + ' m)');
  //Hs = 4σ: measure the variance of the synthesized surface.
  let sum = 0, sum2 = 0, n = 0;
  for(let t = 0; t < 600; t += 0.37) for(let x = 0; x < 200; x += 13){ const y = BU.seaHeight(s8, x, 0, t); sum += y; sum2 += y * y; n++; }
  const sd = Math.sqrt(sum2 / n - (sum / n) * (sum / n));
  ok(near(4 * sd, s8.hs, s8.hs * 0.2), 'synthesized surface has the Hs it claims (4σ = ' + (4 * sd).toFixed(2) + ' m)');
  const b = BU.createBody([4.2, 1.1, 1.6], 0.5, 1.1 * 0.5 - 1.1 * 0.5 / 1.025);
  let maxT = 0, ok2 = true;
  for(let i = 0; i < 60 * 30; i++){
    const tt = i / 60;
    BU.step(b, (x, z) => BU.seaHeight(s20, x, z, tt), 1 / 60);
    if(!isFinite(b.y) || Math.abs(b.y) > 20) ok2 = false;
    maxT = Math.max(maxT, 2 * Math.acos(Math.min(1, Math.abs(b.q[3]))) * 180 / Math.PI);
  }
  ok(ok2, 'a rowing boat in a 20 m/s sea stays finite and on the water for 30 s');
  ok(maxT <= 25.01, 'tilt never exceeds the 25° clamp (max ' + maxT.toFixed(1) + '°)');
}

console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
