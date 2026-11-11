//check-breach — WaterSolve._breachDams (2026-11-11): a small closed hollow on a river's way down is
//a dam to cut through, not a lake to fill and leave over the lowest point of its rim.
//  1. A creek in a walled channel meets a 0.9 m rise across its floor. Beside the hollow behind it
//     the wall has a notch whose sill is 0.2 m LOWER than the top of the rise. Filled (breachDams:false, the control) the
//     water pours out through the notch onto the hillside (a spill fork may keep a share); breached, it stays in its
//     channel and no pond stands behind the rise.
//  2. A basin 3 m deep is a lake either way.
//  3. A shallow hollow that holds a lake marker is the user's lake: never breached.
//  4. A low fall's dug plunge pool (0.6 m) keeps its water on the re-solve with its sites.
const { loadEngine, assert } = require('./common');
const Solve = loadEngine();
const m = 96, geom = { spacingWorld: 1, vScale: 100 }, vr0 = 0;
const N = v => (v - vr0) / geom.vScale, M = v => v * geom.vScale + vr0;
const at = (x, y) => y * m + x;
//a channel down +y between 3 m walls (6..12 m either side of x = 48), the hillside falling away
//beyond the left wall from just over the channel's floor; `floorAdd(x, y)` shapes the floor, `wallCut(x, y)` returns a wall height override
function ground(floorAdd, wallCut){
  const g = new Float32Array(m * m);
  for(let y = 0; y < m; y++) for(let x = 0; x < m; x++){
    const floor = 50 - 0.05 * y, d = Math.abs(x - 48);
    let hM = d <= 6 ? floor + 0.02 * d : (d <= 12 ? floor + 3 : (x < 48 ? floor + 0.2 - 0.3 * (36 - x) : floor + 3));
    if(d <= 6 && floorAdd) hM += floorAdd(x, y);
    if(wallCut){ const o = wallCut(x, y, floor); if(o != null) hM = o; }
    g[at(x, y)] = N(hM);
  }
  return g;
}
const run = (g, params, intents, extra) => Solve.run(Object.assign({ grid: g, w: m, h: m, geom, intents, params: Object.assign({ routeWander: 0 }, params) }, extra || {}));
const src = { sources: [{ cx: 48, cy: 6, discharge: 3 }] };
const inChannel = (r, y) => { let q = 0; for(let x = 42; x <= 54; x++) q = Math.max(q, r.discharge[at(x, y)]); return q; };
//(the hillside beyond the left wall, over the rows the notch pours onto)
const offLeft = r => { let q = 0; for(let y = 48; y <= 64; y++) for(let x = 2; x < 36; x++) q = Math.max(q, r.discharge[at(x, y)]); return q; };

//--- 1. the rise and the notch ---
{
  const g = ground((x, y) => (y >= 60 && y <= 62) ? 0.9 : 0,
                   (x, y, floor) => (x >= 36 && x <= 41 && y >= 52 && y <= 54) ? floor + 0.3 : null);
  const fill = run(g, { breachDams: false }, src), cut = run(g, {}, src);
  assert(inChannel(fill, 80) < 2 && offLeft(fill) > 1,
         `(control) filled, the water pours out through the notch onto the hillside (Q ${offLeft(fill).toFixed(2)} of 3 there, ${inChannel(fill, 80).toFixed(2)} left in the channel)`);
  assert(inChannel(cut, 80) > 2.9 && offLeft(cut) < 0.1,
         `breached, all of it stays in its channel (Q ${inChannel(cut, 80).toFixed(2)} below the rise, ${offLeft(cut).toFixed(2)} on the hillside)`);
  const pondF = fill.bodies.filter(b => b.auto).length, pondC = cut.bodies.filter(b => b.auto).length;
  assert(pondF >= 1 && pondC === 0, `...and no pond stands behind the rise (${pondF} filled, ${pondC} breached)`);
  assert(cut.stats.damsBreached >= 1 && cut.stats.breachCells <= 12, `one short cut (${cut.stats.damsBreached} dam, ${cut.stats.breachCells} cells)`);
  assert(g[at(48, 61)] === Math.fround(N(50 - 0.05 * 61 + 0.9)), 'the caller\'s grid is not touched');
}
//--- 2. a real basin ---
{
  const g = ground((x, y) => (y >= 40 && y <= 52) ? -3 * Math.max(0, 1 - Math.hypot(x - 48, y - 46) / 6) : 0);
  const cut = run(g, {}, src), lake = cut.bodies.filter(b => b.auto);
  assert(lake.length === 1 && lake[0].areaM2 > 40, `a 3 m basin is still a lake (${lake.map(b => Math.round(b.areaM2) + ' m2').join(', ')})`);
  assert(inChannel(cut, 80) > 2.5, `...and its creek runs on below it (Q ${inChannel(cut, 80).toFixed(2)})`);
}
//--- 3. the user's lake ---
{
  const g = ground((x, y) => (y >= 60 && y <= 62) ? 0.6 : 0);
  const level = N(50 - 0.05 * 59 + 0.5);
  const cut = run(g, {}, { sources: src.sources, lakes: [{ cx: 48, cy: 58, level }] });
  const lake = cut.bodies.filter(b => b.kind === 'lake' && !b.auto);
  assert(lake.length === 1 && lake[0].areaM2 > 20, `a shallow hollow with a lake marker in it keeps its lake (${lake.map(b => Math.round(b.areaM2) + ' m2').join(', ')})`);
}
//--- 4. a low fall's plunge pool ---
{
  const g = ground((x, y) => y > 50 ? -2 : 0);
  const P = { routeWander: 0 };
  const r1 = Solve.run({ grid: g, w: m, h: m, geom, intents: src, params: P });
  const c = Solve.carveChannels({ grid: g, w: m, h: m, geom, solve: r1, params: P });
  const g2 = Float32Array.from(g, (v, i) => v + c.delta[i]);
  const S = c.fallSites[0];
  const r2 = Solve.run({ grid: g2, w: m, h: m, geom, intents: src, params: P, fallSites: c.fallSites });
  const pc = S ? at(Math.round(S.pool.x), Math.round(S.pool.y)) : -1;
  assert(S && S.pool.kind === 'dug' && S.pool.depth < 1, `a 2 m ledge gets a site with a shallow dug pool (${S ? S.pool.depth.toFixed(2) : '-'} m)`);
  assert(pc >= 0 && r2.depth[pc] > 0.3, `...which still holds its water on the re-solve (${pc >= 0 ? r2.depth[pc].toFixed(2) : '-'} m at its centre)`);
  const r2off = Solve.run({ grid: g2, w: m, h: m, geom, intents: src, params: Object.assign({ breachDams: false }, P), fallSites: c.fallSites });
  assert(Math.abs(r2.depth[pc] - r2off.depth[pc]) < 0.02, `...the same as with breaching off (${r2off.depth[pc].toFixed(2)} m)`);
}
if(process.exitCode) console.error('check-breach: FAIL'); else console.log('check-breach: all ok');
