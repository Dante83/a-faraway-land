//check-fall-sites — WaterSolve.carveChannels stage 1c: THE RIVER OWNS ITS FALLS (2026-09-23).
//Every fall becomes one canonical site: a level approach tread, a straight lip square to the
//reach, a vertical face, steps of at most carveFallMaxStepM, a plunge pool 0.3 x the drop at each
//landing, banks blended inside the corridor. Synthetic creeks on 1 m cells, all running OFF the
//grid's axes (atan ½), so the lip must follow the reach and not D8's axis or diagonal.
//  1. An 18 m sheer ledge with a 0.6 m sill behind its lip and a 1.5 m rock notch in it: three
//     6 m steps (a gorge cut back into the approach), lips square and level, no sill, pools at
//     0.3 x the drop, each step one exported segment carrying its site.
//  2. A 45° chute: a staircase whose treads hold the jet's landing and its pool.
//  3. A plunge into a lake: the lake is the pool, and it is never carved.
//  4. A sea cliff: a notch in the channel only, a scour pool in the seabed with its sand in a
//     rim that stays under the sea.
//  5. carveFallSites:false: no sites.
//  6. A site deeper than carveFallMaxCutM is skipped; its segment exports without a site.
//  7. The carve <-> shallow-water loop (WaterCarveLoop) holds with the pools in place and ships
//     the sites of the round it keeps.
//  8. Two ledges 10 m apart are ONE staircase: the second's approach reaches back to the first's
//     pool at the first's lower tread, so no strip of old ground stands between them as a sill.
const fs = require('fs');
const path = require('path');
const { loadEngine, assert } = require('./common');

const Solve = loadEngine();
const ALand = { runtime: { terrain: { WaterSolve: Solve } } };
new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/terrain/WaterCarveLoop.js'), 'utf8'))(ALand);
const Loop = ALand.runtime.terrain.WaterCarveLoop;
const D = Solve.DEFAULTS;
const m = 160, geom = { spacingWorld: 1, vScale: 100 }, vr0 = -20;
const fx = 2 / Math.sqrt(5), fy = 1 / Math.sqrt(5);          //the reach, off-axis
const ox = 8, oy = 30;                                          //where u = 0 lies
const uvOf = (x, y) => { const dx = x + 0.5 - ox, dy = y + 0.5 - oy; return [dx * fx + dy * fy, -dx * fy + dy * fx]; };

//A creek along u in a parabolic channel (5 m half-width, 0.5 m deep) between walls rising past
//|v| = 20 m. floorAt(u) is the thalweg in metres, extra(u, v) any local feature.
function creek(floorAt, extra){
  const g = new Float32Array(m * m);
  for(let y = 0; y < m; y++) for(let x = 0; x < m; x++){
    const [u, v] = uvOf(x, y), d = Math.abs(v), t = d / 5;
    const hM = floorAt(u) + 0.02 * d + 0.6 * 6 * Math.log1p(Math.exp((d - 20) / 6)) - 0.5 * Math.max(0, 1 - t * t) + (extra ? extra(u, v) : 0);
    g[y * m + x] = (hM - vr0) / geom.vScale;
  }
  return g;
}
const srcAt = u => ({ cx: Math.round(ox + fx * u - 0.5), cy: Math.round(oy + fy * u - 0.5) });
function solve(g, params, intents){
  const P = Object.assign({ routeWander: 0 }, params);
  const r1 = Solve.run({ grid: g, w: m, h: m, geom, intents, params: P });
  const c = Solve.carveChannels({ grid: g, w: m, h: m, geom, solve: r1, params: P });
  const g2 = Float32Array.from(g, (v, i) => v + c.delta[i]);
  const r2 = Solve.run({ grid: g2, w: m, h: m, geom, intents, params: P });
  const hit = Solve.attachFallSites(r2.waterfalls, c.fallSites, geom.spacingWorld);
  return { r1, c, g2, r2, hit };
}
const M = v => v * geom.vScale + vr0;                           //normalized -> metres
const deg = r => r * 180 / Math.PI;
//cells of the carved ground in a site's frame (s along the reach from the lip, t across)
function cellsNear(S, sLo, sHi, tMax){
  const out = [];
  for(let y = 0; y < m; y++) for(let x = 0; x < m; x++){
    const dx = x - S.x, dy = y - S.y, s = dx * S.fx + dy * S.fy, t = -dx * S.fy + dy * S.fx;
    if(s >= sLo && s <= sHi && Math.abs(t) <= tMax) out.push({ i: y * m + x, s, t });
  }
  return out;
}
const desc = sites => sites.map(S => `${S.step + 1}/${S.steps} ${S.drop.toFixed(2)} m ${S.pool.kind}`).join(', ');

//--- 1. the 18 m ledge ---
{
  const L = 70;
  const floorAt = u => u < L ? 60 - 0.01 * u : (u < L + 1 ? 59.3 - 18 * (u - L) : 41.3 - 0.01 * (u - L - 1));
  const extra = (u, v) => (u > L - 1.5 && u <= L ? 0.6 : 0)                        //a sill at the brink
                        + (u > L - 2 && u <= L && v > 2 && v < 3.5 ? -1.5 : 0);     //a rock notch in it
  const intents = { sources: [{ ...srcAt(6), discharge: 9.1 }] };
  const R = solve(creek(floorAt, extra), {}, intents);
  const S = R.c.fallSites;
  assert(S.length === 3 && S.every(s => s.cascade === S[0].cascade && Math.abs(s.drop - 6) < 0.4),
         `the 18 m ledge is three steps of about 6 m (${desc(S)})`);
  const off = Math.max(...S.map(s => Math.abs(deg(Math.atan2(s.fy, s.fx) - Math.atan2(fy, fx)))));
  assert(off < 3, `each lip is square to the reach, not to D8's axis (worst ${off.toFixed(2)}°)`);
  let worstLip = 0, worstSill = 0;
  for(const s of S){
    const row = cellsNear(s, -1.5, 0, s.halfW - 1).map(c => M(R.g2[c.i]));
    worstLip = Math.max(worstLip, Math.max(...row) - Math.min(...row));
    //the approach: nothing along it stands above the lip row (no sill), nothing sits in a hollow
    const app = cellsNear(s, -Math.min(s.approach, D.carveFallApproachM) + 0.5, 0, s.halfW - 1).map(c => M(R.g2[c.i]) - M(s.level));
    worstSill = Math.max(worstSill, Math.max(...app.map(Math.abs)));
  }
  assert(worstLip < 0.03, `each lip is level across the wet width (worst spread ${(100 * worstLip).toFixed(1)} cm)`);
  assert(worstSill < 0.1, `each approach is a flat tread at the lip: no sill, no notch (worst ${(100 * worstSill).toFixed(1)} cm)`);
  const pools = S.filter(s => s.pool.kind === 'dug').map(s => {
    const low = Math.min(...cellsNear(s, 0.5, s.landing + 1, 1.5).map(c => M(R.g2[c.i])));
    return (M(s.below) - low) / s.drop;
  });
  assert(pools.length === 3 && pools.every(k => Math.abs(k - D.carveFallPoolK) < 0.05),
         `each landing is a pool ${D.carveFallPoolK} x its drop deep (${pools.map(k => k.toFixed(2)).join(', ')})`);
  assert(R.c.stats.maxCutM <= D.carveFallMaxCutM + D.carveFallPoolK * 6 + 0.01,
         `the gorge stays inside its cap, pools below it (deepest cut ${R.c.stats.maxCutM.toFixed(1)} m)`);
  const segs = R.r2.waterfalls.filter(f => f.site);
  assert(R.hit === 3 && segs.length === 3, `each step's segment carries its site (${R.hit} of ${R.r2.waterfalls.length} segments)`);
  const R2 = solve(creek(floorAt, extra), {}, intents);
  let dMax = 0; for(let i = 0; i < R.c.delta.length; i++) dMax = Math.max(dMax, Math.abs(R.c.delta[i] - R2.c.delta[i]));
  assert(dMax === 0, `the carve is deterministic (max diff ${dMax})`);
  const re = Solve.rescaleFallSites(S, m, 2 * m);
  assert(Math.abs(re[0].x - (2 * (S[0].x + 0.5) - 0.5)) < 1e-9 && re[0].drop === S[0].drop,
         `sites rescale to another grid (x ${S[0].x.toFixed(2)} -> ${re[0].x.toFixed(2)})`);

  //7. the loop: the shallow water here is D8's own water (it stays where D8 put it), so the
  //   first round must already hold, pools and all, and hand back that round's sites
  const g0 = creek(floorAt, extra), P7 = { routeWander: 0, lbm: true };
  Loop.run({ grid: g0, w: m, h: m, geom, intents, params: P7,
             solveD8: g => Promise.resolve(Solve.run({ grid: g, w: m, h: m, geom, intents, params: P7 })),
             refineFV: (bed, s) => Promise.resolve({ boxes: [], spillRatio: 0 }) })
    .then(r => {
      assert(r.rounds.length === 1 && r.rounds[0].spill <= Solve._mergeParams({}).carveSpillTarget &&
             r.fallSites.length === 3,
             `the carve loop holds with the pools in place (spill ${r.rounds[0].spill}x) and ships ${r.fallSites.length} sites`);
      const bed = r.bed, lows = r.fallSites.filter(t => t.pool.kind === 'dug').map(t => {
        const c = cellsNear(t, t.landing - 0.5, t.landing + 0.5, 0.8)[0];
        return c ? M(bed[c.i]) : NaN;
      });
      assert(lows.every((v, k) => v < M(r.fallSites[k].below) - 1), `the round it ships has the pools in its bed (${lows.map(v => v.toFixed(1)).join(', ')} m)`);
      console.log(process.exitCode ? 'check-fall-sites: FAIL' : 'check-fall-sites: PASS');
    }, e => { console.error(e); process.exitCode = 1; console.log('check-fall-sites: FAIL'); });

  //6. the same ledge under a 5 m cut cap: no room for the gorge, so no site, and the segment
  //   exports as a plain fall for a-water to trace
  const C = solve(creek(floorAt, extra), { carveFallMaxCutM: 5 }, intents);
  assert(C.c.fallSites.length === 0 && C.c.stats.fallSitesSkipped >= 1 && C.r2.waterfalls.length >= 1 &&
         C.r2.waterfalls.every(f => !f.site),
         `a site deeper than carveFallMaxCutM is skipped (${C.c.stats.fallSitesSkipped}), its fall exports plain`);
}

//--- 2. a 45° chute ---
{
  const floorAt = u => u < 60 ? 60 - 0.01 * u : (u < 72 ? 59.4 - (u - 60) : 47.4 - 0.01 * (u - 72));
  const intents = { sources: [{ ...srcAt(6), discharge: 6.4 }] };
  const R = solve(creek(floorAt), {}, intents);
  const S = R.c.fallSites;
  const treads = S.filter(s => s.step > 0).map(s => s.approach - (s.landing + s.pool.radius + D.carveFallApproachM));
  assert(S.length >= 2 && S.every(s => s.drop >= D.waterfallMinDropM) && treads.every(d => d >= -0.01),
         `the chute is a staircase whose treads hold each landing and pool (${desc(S)})`);
  assert(R.r2.waterfalls.filter(f => f.site).length === S.length, `every step exports as a site (${R.hit})`);
}

//--- 3. a plunge into a lake ---
{
  const L = 60;
  const floorAt = u => u < L ? 60 - 0.01 * u : (u < L + 1 ? 59.4 - 6 * (u - L) : 53.4 - 0.01 * (u - L - 1));
  const lake = (u, v) => { const r = Math.hypot(u - (L + 14), v) / 14; return r < 1 ? -3 * (1 - r * r) : 0; };
  const intents = { sources: [{ ...srcAt(6), discharge: 4 }] };
  const R = solve(creek(floorAt, lake), {}, intents);
  const S = R.c.fallSites;
  assert(S.length === 1 && S[0].pool.kind === 'lake', `the fall lands in the lake, which is its pool (${desc(S)})`);
  let touched = 0, lakeCells = 0;
  for(let i = 0; i < m * m; i++) if(R.r1.body[i] >= 0){ lakeCells++; if(R.c.delta[i] !== 0) touched++; }
  assert(lakeCells > 100 && touched === 0, `the lake is never carved (${lakeCells} cells, ${touched} touched)`);
}

//--- 4. a sea cliff ---
{
  const L = 60;
  const floorAt = u => u < L ? 14 - 0.01 * u : (u < L + 1 ? 13.4 - 16 * (u - L) : -2.6 - 0.05 * (u - L - 1));
  const intents = { sources: [{ ...srcAt(6), discharge: 9.1 }], seaLevel: (0 - vr0) / geom.vScale };
  const R = solve(creek(floorAt), {}, intents);
  const S = R.c.fallSites, last = S[S.length - 1];
  assert(S.length === 2 && last && last.pool.kind === 'sea', `the cliff is a staircase into the sea (${desc(S)})`);
  let scour = 0, rim = 0, rimTop = -Infinity, cliffMoved = 0;
  for(let i = 0; i < m * m; i++){
    const x = i % m, y = (i - x) / m, [u, v] = uvOf(x, y);
    const ocean = R.r1.body[i] >= 0 && R.r1.bodies[R.r1.body[i]].kind === 'ocean';
    if(ocean && R.c.delta[i] < 0){ scour++; }
    if(ocean && R.c.delta[i] > 0){ rim++; rimTop = Math.max(rimTop, M(R.g2[i])); }
    if(!ocean && Math.abs(v) > last.halfW + D.carveFallBlendM + 1.5 && u > L - 3 && u < L + 3 && R.c.delta[i] !== 0) cliffMoved++;
  }
  assert(scour > 20, `a scour pool is dug in the seabed at the landing (${scour} cells)`);
  assert(rim > 0 && rimTop <= -0.3 + 1e-3, `its sand is a rim round it that stays under the sea (${rim} cells, top ${rimTop.toFixed(2)} m)`);
  assert(cliffMoved === 0, `the cliff outside the channel is untouched (${cliffMoved} cells moved)`);
}

//--- 8. two ledges, one staircase ---
{
  const floorAt = u => u < 60 ? 60 - 0.01 * u : (u < 61 ? 59.4 - 4 * (u - 60) : (u < 71 ? 55.4 - 0.01 * (u - 61) : (u < 72 ? 55.3 - 4 * (u - 71) : 51.3 - 0.01 * (u - 72))));
  //the rim of an old bowl between them, broken where the creek runs (a sill across the wet width, no dam)
  const bump = (u, v) => (u > 67 && u < 68.5 && Math.abs(v) > 1.5 ? 0.8 : 0);
  const R = solve(creek(floorAt, bump), {}, { sources: [{ ...srcAt(6), discharge: 4 }] });
  const S = R.c.fallSites;
  assert(S.length === 2 && S[0].cascade === S[1].cascade && S[0].step === 0 && S[1].step === 1 && S.every(t => t.steps === 2),
         `two ledges 10 m apart are one staircase (${desc(S)})`);
  if(S.length === 2){
    const between = cellsNear(S[1], -S[1].approach + 0.5, -0.5, 1.5).map(c => M(R.g2[c.i]) - M(S[1].level));
    //the approach falls gently toward its lip from the tread above, never rising on the way
    const drop = M(S[0].below) - M(S[1].level);
    assert(drop >= 0 && drop < 0.1 && Math.max(...between) <= drop + 0.01,
           `...the second's approach runs level from the first's pool to its lip (highest ${(100 * Math.max(...between)).toFixed(1)} cm over it; levels ${M(S[0].below).toFixed(3)} / ${M(S[1].level).toFixed(3)})`);
  }
}

//--- 5. carveFallSites:false ---
{
  const floorAt = u => u < 70 ? 60 - 0.01 * u : (u < 71 ? 59.3 - 18 * (u - 70) : 41.3 - 0.01 * (u - 71));
  const R = solve(creek(floorAt), { carveFallSites: false }, { sources: [{ ...srcAt(6), discharge: 9.1 }] });
  assert(R.c.fallSites.length === 0 && R.hit === 0, 'carveFallSites:false carves no sites');
}
