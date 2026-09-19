//check-physics.js — the LBM reference against answers physics already knows.
const { loadLBM, check, done } = require('./common.js');
const L = loadLBM();

function maxSpeed(s, mask){
  let m = 0;
  for(let i = 0; i < s.N; i++){ if(mask && !mask[i]) continue; const v = Math.hypot(s.ux[i], s.uy[i]); if(v > m) m = v; }
  return m;
}
function bumps(w, h, list){
  const b = new Float64Array(w * h);
  for(let y = 0; y < h; y++) for(let x = 0; x < w; x++){
    let v = 0;
    for(const [cx, cy, r, a] of list) v += a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r));
    b[y * w + x] = v;
  }
  return b;
}

//1. LAKE AT REST over a bumpy bed, all wet: still water must stay still (well-balanced).
{
  const w = 48, h = 48, bed = bumps(w, h, [[16, 16, 6, 0.5], [32, 30, 8, 0.4], [30, 12, 4, 0.3]]);
  const depth0 = bed.map(b => 1.0 - b);
  const s = L.create({ w, h, bed, depth0, hMax: 1.0, edge: 'wall' });
  L.run(s, 3000);
  const u = maxSpeed(s);
  check('lake at rest, all wet: max |u| < 1e-3 m/s after 3000 steps', u < 1e-3, 'max |u| = ' + u.toExponential(2));
}

//2. LAKE AT REST with islands above the water (wet/dry): still, and no water crawls up.
{
  const w = 48, h = 48, bed = bumps(w, h, [[16, 16, 6, 1.4], [32, 30, 8, 0.6]]);
  const depth0 = bed.map(b => Math.max(0, 1.0 - b));
  const s = L.create({ w, h, bed, depth0, hMax: 1.0, edge: 'wall' });
  const v0 = L.volume(s);
  L.run(s, 3000);
  let island = 0;
  for(let i = 0; i < s.N; i++) if(bed[i] > 1.05) island = Math.max(island, s.depth[i]);
  const u = maxSpeed(s);
  check('lake at rest with a dry island: max |u| < 5e-3 m/s', u < 5e-3, 'max |u| = ' + u.toExponential(2));
  check('  no water climbs the island (depth on ground >5 cm above the lake < 1 mm)', island < 1e-3, 'max ' + island.toExponential(2) + ' m');
  check('  volume conserved to 1e-9', Math.abs(L.volume(s) - v0) / v0 < 1e-9, 'drift ' + ((L.volume(s) - v0) / v0).toExponential(2));
}

//3. UNIFORM CHANNEL: periodic, slope as a body force g*S. Steady speed = Manning's.
{
  const w = 16, h = 16, S = 0.002, d = 0.5, n = 0.035;
  const s = L.create({ w, h, bed: new Float64Array(w * h), depth0: d, hMax: d, e: 8, edge: 'periodic', accelX: 9.81 * S, manningN: n });
  L.run(s, 8000);
  const uMan = Math.pow(d, 2 / 3) * Math.sqrt(S) / n;
  const err = Math.abs(s.ux[0] - uMan) / uMan;
  check('uniform channel: speed within 2% of Manning (' + uMan.toFixed(3) + ' m/s)', err < 0.02, 'got ' + s.ux[0].toFixed(3) + ' m/s, ' + (100 * err).toFixed(2) + '%');
}

//4a. DAM BREAK over a WET bed (h_r/h_l = 0.1), frictionless: the Stoker solution. The middle
//    state is 0.3965 h_l and the shock runs at ~3.1 m/s. Checked where the method is sound
//    (middle state, shock); the transcritical point at the dam overshoots (see KNOWN LIMITS).
{
  const w = 800, h = 3, x0 = 400;
  const depth0 = new Float64Array(w * h).fill(0.1);
  for(let y = 0; y < h; y++) for(let x = 200; x < x0; x++) depth0[y * w + x] = 1.0;
  const s = L.create({ w, h, bed: new Float64Array(w * h), depth0, e: 8, edge: 'wall', manningN: 0 });
  while(s.time < 10) L.step(s);
  let mid = 0; for(let x = x0 + 10; x <= x0 + 20; x++) mid += s.depth[w + x] / 11;
  let shock = x0; for(let x = x0; x < w; x++) if(s.depth[w + x] > 0.2) shock = x;
  const shockExp = 3.1 * s.time;
  //Finite volume: 0.4% off. LBM KNOWN LIMIT: measured 20% low at the default tau 0.515 (13% at 0.55). The dam cell sits at
  //the critical point for all t and passes too little flow; viscosity (tau, Smagorinsky) makes
  //it worse, not better. A weir, also a critical section, is fine (check-steady.js), so this
  //is a transient on a flat-bed discontinuity. Graded at 25% so a regression shows, not so it
  //looks better than it is.
  check('wet dam break (Stoker): middle state within 25% of 0.3965 m (LBM KNOWN LIMIT ~20% low; FV ~0.4%)', Math.abs(mid - 0.3965) / 0.3965 < 0.25, mid.toFixed(3) + ' m');
  check('  shock position within 12%', Math.abs((shock - x0) - shockExp) / shockExp < 0.12, (shock - x0) + ' m vs ' + shockExp.toFixed(1));
}

//4b. DAM BREAK over a DRY bed: KNOWN LIMIT, the front is slow. Only checked: it advances,
//    and no water is made or lost on the way.
{
  const w = 400, h = 3, h0 = 1.0, x0 = 150;
  const depth0 = new Float64Array(w * h);
  for(let y = 0; y < h; y++) for(let x = 0; x < x0; x++) depth0[y * w + x] = h0;
  const s = L.create({ w, h, bed: new Float64Array(w * h), depth0, hMax: h0, uMax: 2 * Math.sqrt(9.81 * h0), edge: 'wall', manningN: 0 });
  const v0 = L.volume(s);
  while(s.time < 15) L.step(s);
  let front = x0;
  for(let x = x0; x < w; x++) if(s.depth[w + x] > 0.01) front = x;
  const drift = Math.abs(L.volume(s) - v0) / v0;
  check('dry dam break: the front advances (measured, not graded vs Ritter)', front - x0 > 10,
        (front - x0) + ' m in ' + s.time.toFixed(1) + ' s; Ritter ' + (2 * Math.sqrt(9.81) * s.time).toFixed(0) + ' m');
  check('  volume conserved to 1e-9 through a wetting front', drift < 1e-9, drift.toExponential(2));
}

//4c. THIN WATER ON A STEEP BANK, starting AWAY from rest (the D8 warm start's edge ramp on
//    hero-creek: films of a few mm on a bank rising 0.15 m per cell). Plain m/h velocities blew
//    this up on the first step. It must stay tame and settle.
{
  const w = 40, h = 20;
  const bed = new Float64Array(w * h), depth0 = new Float64Array(w * h), uy0 = new Float64Array(w * h);
  for(let y = 0; y < h; y++) for(let x = 0; x < w; x++){
    const i = y * w + x, d = Math.abs(x - 20);
    bed[i] = d < 6 ? 0 : 0.15 * (d - 5);                     //a flat channel, banks at 0.15 m/cell
    depth0[i] = Math.max(0, 0.4 - bed[i]) + (d >= 6 && d < 9 ? 0.004 : 0);   //plus a film up the bank
    uy0[i] = depth0[i] > 0 ? 0.8 : 0;                        //flowing, not at rest
  }
  const s = L.create({ w, h, bed, depth0, uy0, hMax: 0.5, uMax: 2, edge: 'periodic' });
  let umax = 0;
  for(let k = 0; k < 3000; k++){ L.step(s); for(let i = 0; i < s.N; i++) umax = Math.max(umax, Math.hypot(s.ux[i], s.uy[i])); }
  check('thin film on a steep bank, flowing: no speed ever over 2 m/s', umax < 2, 'max |u| over the run ' + umax.toFixed(2) + ' m/s');
  let hmax = 0; for(let i = 0; i < s.N; i++) hmax = Math.max(hmax, s.depth[i]);
  check('  and no runaway depth (max < 0.6 m)', hmax < 0.6, hmax.toFixed(3) + ' m');
}

//5. MASS: a closed box with a sloshing bump, friction on. The volume never drifts.
{
  const w = 40, h = 40, bed = bumps(w, h, [[10, 30, 5, 0.3]]);
  const depth0 = new Float64Array(w * h);
  for(let i = 0; i < w * h; i++){ const x = i % w, y = (i / w) | 0; depth0[i] = Math.max(0, 0.6 + 0.3 * Math.exp(-((x - 25) ** 2 + (y - 15) ** 2) / 20) - bed[i]); }
  const s = L.create({ w, h, bed, depth0, hMax: 1.0, edge: 'wall' });
  const v0 = L.volume(s);
  L.run(s, 3000);
  const drift = Math.abs(L.volume(s) - v0) / v0;
  check('closed box, sloshing: volume drift < 1e-9', drift < 1e-9, drift.toExponential(2));
}
done();
