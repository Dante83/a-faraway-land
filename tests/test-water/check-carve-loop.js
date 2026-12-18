//check-carve-loop — WaterCarveLoop, the carve <-> shallow-water loop, on synthetic fields
//(no GPU: the shallow water is hand-made or faked; check-carve-loop-gpu.mjs runs the real thing).
//  1. A branch's discharge is measured as a flux across a contour, within 10 %.
//  2. A branch carrying 40 % of the channel's water is kept; one carrying 10 % is walled.
//  3. A wall stands at the channel's water level plus freeboard where the branch broke out,
//     and compose() never raises the ground more than carveMaxBankFillM.
//  4. A spring pool on a dome's summit lets its water out one way only, down its channel.
//  5. run(): a round that spills gets a wall, the next round holds, and that round ships, with D8
//     answered inline and the way the editor's worker answers it.
const fs = require('fs');
const path = require('path');
const { loadEngine, tiltedPlane, GEOM, assert } = require('./common');

const Solve = loadEngine();
const ALand = { runtime: { terrain: { WaterSolve: Solve } } };
new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/terrain/WaterCarveLoop.js'), 'utf8'))(ALand);
const Loop = ALand.runtime.terrain.WaterCarveLoop;
const P = Solve._mergeParams({});
const vScale = GEOM.vScale, dx = GEOM.spacingWorld;

//--- 1-3: a channel down x = 40..44 with two side branches running out to +x ---------------
{
  const n = 96, N = n * n;
  //flat under the channel, falling away to +x (0.25 m a cell) so a branch has a way downhill
  const ground = new Float32Array(N);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++) ground[y * n + x] = 0.3 - Math.max(0, x - 44) * 0.25 / vScale;
  const chanMask = new Uint8Array(N);
  const d8 = { depth: new Float32Array(N), level: new Float32Array(N).fill(-1), body: new Int32Array(N).fill(-1),
               discharge: new Float32Array(N) };
  const fv = { depth: new Float32Array(N), level: new Float32Array(N).fill(-1),
               velX: new Float32Array(N), velZ: new Float32Array(N) };
  const lvl = 0.3 + 0.3 / vScale;
  for(let y = 0; y < n; y++) for(let x = 40; x <= 44; x++){
    const i = y * n + x;
    chanMask[i] = 1; d8.depth[i] = 0.3; d8.level[i] = lvl; d8.discharge[i] = 10;
    fv.depth[i] = 0.3; fv.level[i] = lvl; fv.velZ[i] = 1;
  }
  //branch A: 5 rows, 0.2 m deep at 1 m/s -> 5 x 0.2 x 1 x 4 m = 4 m3/s (40 %)
  //branch B: 3 rows, 0.05 m deep at 5/3 m/s -> 3 x 0.05 x 5/3 x 4 m = 1 m3/s (10 %)
  const branch = (y0, y1, d, u) => {
    for(let y = y0; y <= y1; y++) for(let x = 45; x < 90; x++){
      const i = y * n + x;
      fv.depth[i] = d; fv.level[i] = ground[i] + d / vScale; fv.velX[i] = u;
    }
  };
  branch(20, 24, 0.2, 1);
  branch(60, 62, 0.05, 5 / 3);
  const ctx = { w: n, h: n, geom: GEOM, params: P, bed: ground, channelMask: chanMask, d8, fv };
  const a = Loop.analyze(ctx);
  const A = a.branches.find(b => b.bestRoot >= 0 && Math.floor(b.bestRoot / n) >= 20 && Math.floor(b.bestRoot / n) <= 24);
  const B = a.branches.find(b => b.bestRoot >= 0 && Math.floor(b.bestRoot / n) >= 60 && Math.floor(b.bestRoot / n) <= 62);
  assert(a.branches.length === 2 && A && B, `two branches found outside the channel (${a.branches.length})`);
  assert(Math.abs(A.Q - 4) <= 0.4 && Math.abs(B.Q - 1) <= 0.1, `flux across the contour: A ${A.Q.toFixed(2)} of 4, B ${B.Q.toFixed(2)} of 1 m3/s`);
  assert(A.keep && !B.keep, `40 % is kept as a side channel, 10 % is walled (shares ${A.share.toFixed(2)} / ${B.share.toFixed(2)})`);

  const reach = Loop.traceReach(ctx, a, A);
  assert(reach && reach.cells.length > 20, `the kept branch traces a reach (${reach ? reach.cells.length : 0} cells)`);

  const wallT = new Float32Array(N).fill(-Infinity);
  const keepCells = new Uint8Array(N); reach.cells.forEach(i => { keepCells[i] = 1; });
  Loop.stampWalls(ctx, a, [B], keepCells, wallT);
  const crest = (lvl + P.carveFreeboardM / vScale);
  const atB = wallT[61 * n + 46], atA = wallT[22 * n + 46];
  assert(Math.abs(atB - crest) * vScale < 0.01, `the wall across B stands at the channel level + freeboard (${((atB - ground[61 * n + 46]) * vScale).toFixed(2)} m over the ground)`);
  assert(atA === -Infinity, 'no wall across the kept side channel');

  //compose caps the raise at carveMaxBankFillM over the original ground
  const deep = new Float32Array(N).fill(0.3 - 10 / vScale);        //ground 10 m below the crest
  const d = Loop.compose(deep, { delta: new Float32Array(N), channelMask: new Uint8Array(N) }, wallT, P, vScale);
  let maxRaise = 0; for(let i = 0; i < N; i++) maxRaise = Math.max(maxRaise, d[i] * vScale);
  assert(maxRaise <= P.carveMaxBankFillM + 1e-4 && maxRaise > P.carveMaxBankFillM - 0.01, `walls never raise more than carveMaxBankFillM (${maxRaise.toFixed(2)} m)`);
}

//--- 4: a spring pool on a dome's summit ----------------------------------------------------
{
  const n = 128, N = n * n, cx = 64, cy = 64;
  const dome = new Float32Array(N);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const r = Math.hypot(x - cx, y - cy) * dx;             //metres
    //a flat cap ~40 m across falling away as a gentle dome, tilted a touch toward +y
    dome[y * n + x] = (60 - 0.0004 * r * r - 0.02 * (y - cy) * dx) / vScale;
  }
  const opts = { w: n, h: n, geom: GEOM, params: { routeWander: 0 },
                 intents: { seaLevel: 0.5 / vScale, sources: [{ cx, cy, discharge: 12.5 }] } };
  const res = Solve.run(Object.assign({ grid: dome }, opts));
  const escapes = pool => {
    const c = Solve.carveChannels({ grid: dome, w: n, h: n, geom: GEOM, params: { routeWander: 0, carveSourcePool: pool },
                                    solve: res, sources: opts.intents.sources });
    const g = dome.map((v, i) => v + c.delta[i]);
    //The pool stands at about the source's original ground (the carve's surface there). Flood
    //everything below that from the source, out to the pool's berm, and see which
    //ways the water gets out.
    const src = cy * n + cx, lvlSrc = dome[src] - 0.01 / vScale;
    let o = src; for(let k = 0; k < 6 && res.down[o] >= 0; k++) o = res.down[o];
    const oa = Math.atan2(Math.floor(o / n) - cy, (o % n) - cx);
    const RING = 5, seen = new Uint8Array(N), stack = [src];      //on the pool's berm, 20 m out
    let out = 0, wrong = 0;
    seen[src] = 1;
    while(stack.length){
      const i = stack.pop(), x = i % n, y = (i - x) / n;
      const r = Math.hypot(x - cx, y - cy);
      if(r >= RING){
        out++;
        let dAng = Math.abs(Math.atan2(y - cy, x - cx) - oa); if(dAng > Math.PI) dAng = 2 * Math.PI - dAng;
        if(dAng > Math.PI / 3) wrong++;
        continue;
      }
      for(let dy = -1; dy <= 1; dy++) for(let dxx = -1; dxx <= 1; dxx++){
        const j = (y + dy) * n + (x + dxx);
        if(!seen[j] && g[j] < lvlSrc){ seen[j] = 1; stack.push(j); }
      }
    }
    return { out, wrong, pools: c.stats.pools, mask: c.channelMask[src] };
  };
  const without = escapes(false), withPool = escapes(true);
  assert(without.wrong >= 5, `(control) without a pool the cap spills every way (${without.wrong} of ${without.out} escape cells off the outlet)`);
  assert(withPool.pools === 1 && withPool.mask === 1, 'the source gets one pool, inside the channel mask');
  assert(withPool.out > 0 && withPool.wrong === 0, `with it, water leaves only toward the outlet (${withPool.out} escape cells, ${withPool.wrong} off the outlet)`);
}

//--- 5: run() walls a spilling branch and ships the round that holds ------------------------
//Twice: with D8 inline (the headless page) and with D8 answered the way the editor's worker
//answers it, a message whose own `type` is 'done' and whose water type rides as `waterType`.
function loopCase(label, shape){
  const n = 96, N = n * n;
  const g0 = tiltedPlane(n, 0.45, 0.40);
  const intents = { seaLevel: null, sources: [{ cx: 48, cy: 4, discharge: 12.5 }], lakes: [], sinks: [] };
  //(carveIncisionK 0: an incised channel already sits under the land, so the wall at its water
  //level raises nothing and the faked spill below, keyed to a raised bank, never stops; this
  //guards the loop's walling of an at-grade channel)
  const params = { routeWander: 0, lbm: true, carveIncisionK: 0 };
  const spillRows = [40, 44], spillX = [51, 80];
  let calls = 0;
  const out = [];
  //The shallow water: D8's answer, plus a 4 cm sheet out to +x unless a wall stands where it leaves.
  const refineFV = (bed, s) => {
    calls++;
    const raised = (bed[42 * n + 52] - g0[42 * n + 52]) * vScale;
    if(raised < 0.1){
      for(let y = spillRows[0]; y <= spillRows[1]; y++) for(let x = spillX[0]; x <= spillX[1]; x++){
        const i = y * n + x;
        s.depth[i] = 0.04; s.level[i] = bed[i] + 0.04 / vScale; s.velX[i] = 1; s.type[i] = 2;
      }
    }
    return Promise.resolve({ boxes: [], spillRatio: 0 });
  };
  return Loop.run({ grid: g0, w: n, h: n, geom: GEOM, intents, params,
             solveD8: g => Promise.resolve(shape(Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents, params }))),
             refineFV, log: l => out.push(l) }).then(r => {
    out.forEach(l => console.log('    ' + l));
    assert(r.rounds.length === 2 && r.rounds[0].spill > P.carveSpillTarget && r.rounds[1].spill <= P.carveSpillTarget,
           `${label}: round 1 spills (${r.rounds[0].spill}x), round 2 holds (${r.rounds[1] && r.rounds[1].spill}x)`);
    assert(r.best === 1 && calls === 2, `${label}: the holding round ships (best ${r.best + 1}, ${calls} shallow-water runs)`);
    const raise = r.carveDelta[42 * n + 52] * vScale;
    assert(raise >= 0.1 && raise <= P.carveMaxBankFillM + 1e-4, `${label}: its delta carries the wall (${raise.toFixed(2)} m)`);
  });
}
const workerShaped = r => { const m = Object.assign({}, r, { type: 'done', waterType: r.type }); return m; };
loopCase('inline', r => r)
  .then(() => loopCase('worker-shaped', workerShaped))
  .then(() => console.log(process.exitCode ? 'check-carve-loop: FAIL' : 'check-carve-loop: PASS'))
  .catch(e => { console.error(e); process.exitCode = 1; console.log('check-carve-loop: FAIL'); });
