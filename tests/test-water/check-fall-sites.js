//check-fall-sites — WaterSolve.carveChannels stage 1c: THE RIVER OWNS ITS FALLS (2026-09-23).
//Every fall becomes one canonical site: a level approach tread, a straight lip square to the
//reach, a vertical face, steps of at most carveFallMaxStepM, a plunge pool 0.3 x the drop at each
//landing, banks blended inside the corridor. Synthetic creeks on 1 m cells, all running OFF the
//grid's axes (atan ½), so the lip must follow the reach and not D8's axis or diagonal.
//  1. An 18 m sheer ledge with a 0.6 m sill behind its lip and a 1.5 m rock notch in it: ONE
//     plunge (no limit on a step, Dante 2026-09-23), the lip square and level, a flat approach a
//     wet width long, dry shoulders each side with the face running straight across them, a pool
//     0.3 x the drop, one exported segment carrying the site. With carveFallMaxStepM 8 it is still
//     the old three-step gorge staircase.
//  2. A 45° chute: a staircase whose treads hold the jet's landing and its pool.
//  3. A plunge into a lake: the lake is the pool, and it is never carved.
//  4. A sea cliff: one plunge through a notch, a scour pool in the seabed with its sand in a rim
//     that stays under the sea, and nothing moved past the site's shaped band.
//  5. carveFallSites:false: no sites.
//  6. A site whose treads would cut deeper than carveFallMaxCutM gets a BASIC site instead (one
//     plunge at the brink, no gorge, a cut cap that grows with the drop); with carveFallBasic off
//     it is skipped and its segment exports without a site.
//  7. The carve <-> shallow-water loop (WaterCarveLoop) holds with the pools in place and ships
//     the sites of the round it keeps.
//  8. Two ledges 10 m apart are ONE staircase: the second's approach reaches back to the first's
//     pool at the first's lower tread, so no strip of old ground stands between them as a sill.
//     Re-solved with its sites, each pool stands at the next approach's water, not at its spill
//     (no water climbing out of a pool), and every approach carries q = Q/W.
//  9. The brink drawdown (plain run(), no carve): over a flat approach to a ledge the surface
//     never rises downstream and stands near critical depth at the lip; without it Manning piled
//     the water up behind the lip (falls-lab C's "upwelling").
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
  const r2 = Solve.run({ grid: g2, w: m, h: m, geom, intents, params: P, fallSites: c.fallSites });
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
  const S = R.c.fallSites, t = S[0];
  assert(S.length === 1 && Math.abs(t.drop - 17.8) < 0.5, `the 18 m ledge is one plunge (${desc(S)})`);
  const off = Math.abs(deg(Math.atan2(t.fy, t.fx) - Math.atan2(fy, fx)));
  assert(off < 3, `the lip is square to the reach, not to D8's axis (${off.toFixed(2)}°)`);
  const row = cellsNear(t, -1.5, 0, t.halfW - 1).map(c => M(R.g2[c.i]));
  assert(Math.max(...row) - Math.min(...row) < 0.03, `the lip is level across the wet width, notch and all (spread ${(100 * (Math.max(...row) - Math.min(...row))).toFixed(1)} cm)`);
  //(a funnel since 2026-10-25: the full wet width only near the lip, the creek's own width at the back)
  const hwBack = D.carveApproachTaperK * t.halfW;
  const app = cellsNear(t, -t.approach + 0.5, 0, Math.max(hwBack - 0.5, 0.5)).map(c => M(R.g2[c.i]) - M(t.level));
  assert(t.approach >= t.wetWidth - 0.01 && Math.max(...app.map(Math.abs)) < 0.1,
         `the approach is a flat tread a wet width long, no sill (${t.approach.toFixed(1)} m, worst ${(100 * Math.max(...app.map(Math.abs))).toFixed(1)} cm)`);
  //THE FUNNEL (sunken-shores fall 9, Dante 2026-10-25): its water is the lip's width only over the
  //last carveApproachFullM; at the back it narrows to about the creek's own, not a box of still water.
  const wetAcross = sM => { const xs = cellsNear(t, sM - 0.5, sM + 0.5, t.halfW + t.shoulder).filter(c => R.r2.depth[c.i] > 0.03).map(c => c.t);
                            return xs.length ? Math.max(...xs) - Math.min(...xs) + 1 : 0; };
  const wBack = wetAcross(-t.approach + 1), wLip = wetAcross(-1);
  //(widths of off-axis cells, so a cell or two of slack)
  assert(wLip >= t.wetWidth - 1 && wBack <= 2 * hwBack + 3 && wBack < 0.7 * t.wetWidth,
         `the approach is a funnel: ${wBack.toFixed(1)} m of water at its back, ${wLip.toFixed(1)} m at the lip (wet width ${t.wetWidth.toFixed(1)})`);
  const shelfM = M(t.level) + t.depth + D.carveFreeboardM;
  const sh = cellsNear(t, -t.approach / 2, -0.5, t.halfW + t.shoulder - 0.5).filter(c => Math.abs(c.t) > t.halfW + 0.5).map(c => M(R.g2[c.i]) - shelfM);
  assert(sh.length > 10 && Math.max(...sh.map(Math.abs)) < 0.05, `dry shoulders a freeboard over the water each side (${sh.length} cells, worst ${(100 * Math.max(...sh.map(Math.abs))).toFixed(1)} cm)`);
  const faceSide = cellsNear(t, 0.8, 3.5, t.halfW + t.shoulder - 0.5).filter(c => Math.abs(c.t) > t.halfW + 0.5).map(c => M(t.level) - M(R.g2[c.i]));
  assert(faceSide.length > 4 && Math.min(...faceSide) > 0.5 * t.drop, `the face runs on straight across the shoulders (${faceSide.length} cells, least ${Math.min(...faceSide).toFixed(1)} m below the lip)`);
  const low = Math.min(...cellsNear(t, 0.5, t.landing + 1, 1.5).map(c => M(R.g2[c.i])));
  const kP = (M(t.below) - low) / t.drop;
  assert(t.pool.kind === 'dug' && Math.abs(kP - D.carveFallPoolK) < 0.05, `the landing is a pool ${D.carveFallPoolK} x the drop deep (${kP.toFixed(2)})`);
  let appCut = 0; for(const c of cellsNear(t, -t.approach, -0.5, t.halfW)) appCut = Math.max(appCut, M(creek(floorAt, extra)[c.i]) - M(R.g2[c.i]));
  assert(appCut < 2, `no gorge: the approach cuts no more than its sill and channel (${appCut.toFixed(2)} m)`);
  assert(R.hit === 1 && R.r2.waterfalls.filter(f => f.site).length === 1, `its segment carries the site (${R.hit} of ${R.r2.waterfalls.length})`);
  //the sited fall IS the site: lip centre to pool centre at the pool's water level, the reach,
  //the wet width (D8's cells pointed 24° off and stood on the pool bed, sunken-shores 2026-10-25)
  const fS = R.r2.waterfalls.find(f => f.site);
  assert(fS && fS.cx0 === t.x && fS.cy0 === t.y && fS.h0 === t.level && fS.cx1 === t.pool.x && fS.h1 === t.pool.level &&
         fS.widthM === t.wetWidth && fS.nx * t.fx + fS.ny * t.fy > 0.999,
         `the sited fall is drawn from the site (drop ${fS ? fS.dropM.toFixed(2) : '-'} m to the pool surface, ${fS ? fS.widthM.toFixed(1) : '-'} m wide)`);
  //a wide creek wandering over the brink in several strands: still one fall at the lip
  const across = v => ({ cx: Math.round(ox + fx * 6 - fy * v - 0.5), cy: Math.round(oy + fy * 6 + fx * v - 0.5) });
  const W3 = solve(creek(floorAt, extra), { routeWander: 0.5 }, { sources: [-3, 0, 3].map(v => ({ ...across(v), discharge: 3 })) });
  const near = W3.r2.waterfalls.filter(f => W3.c.fallSites.some(S => Math.hypot(f.cx0 - S.x, f.cy0 - S.y) < S.halfW + 3));
  assert(W3.c.fallSites.length >= 1 && near.length === W3.c.fallSites.length && near.every(f => f.site),
         `three wandering strands over one lip export one fall per site (${near.length} falls, ${W3.c.fallSites.length} sites, ${W3.r2.waterfalls.length} in all)`);
  assert(near.every(f => f.dischargeM3s >= 8), `...carrying all the water (${near.map(f => f.dischargeM3s.toFixed(1)).join(', ')} m³/s)`);
  //the old gorge staircase is still there behind carveFallMaxStepM
  const G8 = solve(creek(floorAt, extra), { carveFallMaxStepM: 8 }, intents).c.fallSites;
  assert(G8.length === 3 && G8.every(s => Math.abs(s.drop - 6) < 0.4), `carveFallMaxStepM 8: the three-step gorge staircase (${desc(G8)})`);
  const R2 = solve(creek(floorAt, extra), {}, intents);
  let dMax = 0; for(let i = 0; i < R.c.delta.length; i++) dMax = Math.max(dMax, Math.abs(R.c.delta[i] - R2.c.delta[i]));
  assert(dMax === 0, `the carve is deterministic (max diff ${dMax})`);
  //THE ROCK BESIDE THE FALL IS DRY (sunken-shores 502,646, 2026-10-26): on the carved ground, and
  //on that ground read back off coarser height tiles the way Compile re-solves it (a tent blur).
  //The lip's discs draped the pool's wall 4 m above the pool. (The face itself is checked on the
  //carved ground only: on the blurred lip the approach stands deep over the top of the face, which
  //a-water's sheet reads, see _stampFallSiteWater.)
  {
    const tent = src => {
      const a = new Float32Array(m * m), b = new Float32Array(m * m), at = (q, x, y) => q[Math.min(m - 1, Math.max(0, y)) * m + Math.min(m - 1, Math.max(0, x))];
      for(let y = 0; y < m; y++) for(let x = 0; x < m; x++) a[y * m + x] = 0.25 * at(src, x - 1, y) + 0.5 * at(src, x, y) + 0.25 * at(src, x + 1, y);
      for(let y = 0; y < m; y++) for(let x = 0; x < m; x++) b[y * m + x] = 0.25 * at(a, x, y - 1) + 0.5 * at(a, x, y) + 0.25 * at(a, x, y + 1);
      return b;
    };
    const Rp = solve(creek(floorAt), {}, intents), Sp = Rp.c.fallSites;     //no sill: the plain ledge
    for(const [name, gr, sites] of [['carved', R.g2, S], ['blurred', tent(R.g2), S], ['plain ledge', Rp.g2, Sp], ['plain ledge blurred', tent(Rp.g2), Sp]]){
      const t = sites[0];
      const r = Solve.run({ grid: gr, w: m, h: m, geom, intents, params: { routeWander: 0 }, fallSites: sites });
      let column = 0, perched = 0, lipWet = 0;
      const lipRow = cellsNear(t, -3, -2, t.halfW - 1);
      for(const c of cellsNear(t, -1.5, t.landing, t.halfW + t.shoulder)) if(r.body[c.i] < 0 && r.depth[c.i] > 0) column = Math.max(column, r.depth[c.i]);
      for(const c of cellsNear(t, 0.01, t.landing + t.pool.radius, 2 * t.halfW + t.shoulder))
        if(Math.abs(c.t) > t.halfW + t.shoulder && r.body[c.i] < 0 && r.depth[c.i] > 0) perched = Math.max(perched, M(r.level[c.i]) - M(t.pool.level));
      for(const c of lipRow) if(r.depth[c.i] > 0.05) lipWet++;
      const blurred = /blurred/.test(name);
      //...and behind the brink row no slab hangs over a fallen bed (Dante 2026-11-26: off-axis
      //lips stood creek 5-9 m deep in the air over the face, a hood the sheet burst through)
      let slab = 0;
      const dHi = Math.min(2, 0.6 * t.approach), stand = Math.max(D.fallSiteBrinkStandM, 3 * t.depth);
      for(const c of cellsNear(t, -dHi + 0.01, -geom.spacingWorld - 0.01, t.halfW))
        if(r.body[c.i] < 0 && r.depth[c.i] > 0) slab = Math.max(slab, r.depth[c.i]);
      assert(slab <= stand + 1e-6, `${name}: no slab behind the brink row (deepest ${slab.toFixed(2)} m, limit ${stand.toFixed(2)} m)`);
      assert((blurred || column < 1.5) && perched < 0.5 && lipWet === lipRow.length,
             `${name}: ${blurred ? '' : `no water on the face (deepest ${column.toFixed(2)} m), `}none perched on the rock beside it (${perched.toFixed(2)} m over the pool), the approach still wet (${lipWet}/${lipRow.length})`);
    }
  }
  const S0 = S;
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
             r.fallSites.length === 1,
             `the carve loop holds with the pools in place (spill ${r.rounds[0].spill}x) and ships ${r.fallSites.length} sites`);
      const bed = r.bed, lows = r.fallSites.filter(t => t.pool.kind === 'dug').map(t => {
        const c = cellsNear(t, t.landing - 0.5, t.landing + 0.5, 0.8)[0];
        return c ? M(bed[c.i]) : NaN;
      });
      assert(lows.every((v, k) => v < M(r.fallSites[k].below) - 1), `the round it ships has the pools in its bed (${lows.map(v => v.toFixed(1)).join(', ')} m)`);
      console.log(process.exitCode ? 'check-fall-sites: FAIL' : 'check-fall-sites: PASS');
    }, e => { console.error(e); process.exitCode = 1; console.log('check-fall-sites: FAIL'); });

  //6. the same ledge under a 0.3 m cut cap: no room for the full site, so a basic one at the
  //   brink; without the fallback, no site, and the segment exports as a plain fall
  const B = solve(creek(floorAt, extra), { carveFallMaxCutM: 0.3 }, intents);
  assert(B.c.fallSites.length === 1 && B.c.stats.fallSitesBasic === 1 && B.c.stats.fallSitesSkipped === 0 &&
         B.r2.waterfalls.some(f => f.site),
         `a site deeper than carveFallMaxCutM falls back to a basic site (${desc(B.c.fallSites)})`);
  const C = solve(creek(floorAt, extra), { carveFallMaxCutM: 0.3, carveFallBasic: false }, intents);
  assert(C.c.fallSites.length === 0 && C.c.stats.fallSitesSkipped >= 1 && C.r2.waterfalls.length >= 1 &&
         C.r2.waterfalls.every(f => !f.site) && C.c.stats.fallSiteSkips.some(k => k.why === 'cut'),
         `...and with carveFallBasic off it is skipped (${C.c.stats.fallSitesSkipped}, why: cut), its fall exports plain`);
}

//--- 1b. a spring ON the face (island-sholes-redux's mountain, 2026-10-16) ---
//The creek begins partway down a 45° face, so there is no ground behind the lip for an approach.
//The full site skipped it ('behind') and the fall was drawn over the raw slope. The basic site
//pours off at the spring in one plunge: its lip is at the spring, never up the hill behind it.
{
  const floorAt = u => u < 40 ? 90 - u : 50 - 0.01 * (u - 40);
  const intents = { sources: [{ ...srcAt(14), discharge: 6.4 }] };
  const R = solve(creek(floorAt), {}, intents);
  const S = R.c.fallSites;
  const lipU = S.length ? uvOf(S[0].x, S[0].y)[0] : NaN;
  assert(S.length === 1 && R.c.stats.fallSitesBasic === 1 && S[0].steps === 1,
         `a spring on a face gets one basic site (${desc(S)})`);
  assert(lipU >= 14 - 1.5 && lipU <= 18, `its lip is at the spring (u ${lipU.toFixed(1)} vs 14), not up the hill behind it`);
  assert(R.r2.waterfalls.some(f => f.site), 'and its fall exports with the site');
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
  //wide enough to take the whole landing line (a narrower one gets a dug pool running into it)
  const lake = (u, v) => { const r = Math.hypot(u - (L + 12), v) / 16; return r < 1 ? -4 * (1 - r * r) : 0; };
  const intents = { sources: [{ ...srcAt(6), discharge: 4 }] };
  const R = solve(creek(floorAt, lake), {}, intents);
  const S = R.c.fallSites;
  //the lake is the pool where it takes the whole landing line; where it does not (this one is
  //lopsided round the creek's own path), a dug pool runs into it at the lake's level
  const lakeM = M(R.r1.bodies[0].level), poolM = S[0] && M(S[0].pool.level);
  assert(S.length === 1 && (S[0].pool.kind === 'lake' || (S[0].pool.kind === 'dug' && Math.abs(poolM - lakeM) < 0.35)),
         `the fall lands in the lake, or a pool dug into it at its level (${desc(S)}, pool ${poolM.toFixed(2)} m, lake ${lakeM.toFixed(2)} m)`);
  let touched = 0, lakeCells = 0;
  for(let i = 0; i < m * m; i++) if(R.r1.body[i] >= 0){ lakeCells++; if(R.c.delta[i] !== 0) touched++; }
  //(but for the notch where its creek leaves: the bed is cut back into a pond the solve found, 1f)
  assert(lakeCells > 100 && touched <= 0.03 * lakeCells, `the lake is not carved, bar its outlet's notch (${lakeCells} cells, ${touched} touched)`);
}

//--- 4. a sea cliff ---
{
  const L = 60;
  const floorAt = u => u < L ? 14 - 0.01 * u : (u < L + 1 ? 13.4 - 16 * (u - L) : -2.6 - 0.05 * (u - L - 1));
  const intents = { sources: [{ ...srcAt(6), discharge: 9.1 }], seaLevel: (0 - vr0) / geom.vScale };
  const R = solve(creek(floorAt), {}, intents);
  const S = R.c.fallSites, last = S[S.length - 1];
  assert(S.length === 1 && last && last.pool.kind === 'sea', `the cliff is one plunge into the sea (${desc(S)})`);
  let scour = 0, rim = 0, rimTop = -Infinity, cliffMoved = 0;
  for(let i = 0; i < m * m; i++){
    const x = i % m, y = (i - x) / m, [u, v] = uvOf(x, y);
    const ocean = R.r1.body[i] >= 0 && R.r1.bodies[R.r1.body[i]].kind === 'ocean';
    if(ocean && R.c.delta[i] < 0){ scour++; }
    if(ocean && R.c.delta[i] > 0){ rim++; rimTop = Math.max(rimTop, M(R.g2[i])); }
    const band = Math.max(last.halfW + last.shoulder, last.pool.radius) + Math.max(D.carveFallBlendM, D.carveFallBlendK * last.wetWidth);
    if(!ocean && Math.abs(v) > band + 1.5 && u > L - 3 && u < L + 3 && R.c.delta[i] !== 0) cliffMoved++;
  }
  assert(scour > 20, `a scour pool is dug in the seabed at the landing (${scour} cells)`);
  assert(rim > 0 && rimTop <= -0.3 + 1e-3, `its sand is a rim round it that stays under the sea (${rim} cells, top ${rimTop.toFixed(2)} m)`);
  assert(cliffMoved === 0, `the cliff past the site's shaped band is untouched (${cliffMoved} cells moved)`);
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
    //the water: the first pool stands at the second approach's top water, and the approaches carry Q/W
    const at = (t, sM) => { const x = Math.round(t.x + t.fx * sM), y = Math.round(t.y + t.fy * sM); return y * m + x; };
    const pool = R.r2.level[at(S[0], S[0].landing)], appTop = R.r2.level[at(S[1], -S[1].approach + 1)];
    assert(Math.abs(M(pool) - M(appTop)) < 0.03 && R.r2.depth[at(S[0], S[0].landing)] > 0,
           `...its pool stands at the next approach's water, not its spill (${M(pool).toFixed(2)} vs ${M(appTop).toFixed(2)} m)`);
    //(the first approach is a funnel, so per metre its back carries more than Q/W: evenly across
    //its middle, and never less)
    let worst = 0, info = [];
    for(const t of S){
      const tMax = (t.step === 0 ? D.carveApproachTaperK : 1) * t.halfW - 0.5;
      const qs = cellsNear(t, -t.approach + 0.5, -t.approach + 1.5, tMax).map(c => R.r2.depth[c.i] * Math.hypot(R.r2.velX[c.i], R.r2.velZ[c.i]) / (t.discharge / t.wetWidth));
      const lo = Math.min(...qs), hi = Math.max(...qs);
      worst = Math.max(worst, (hi - lo) / hi, lo < 0.95 ? 1 : 0);
      info.push(lo.toFixed(2) + '..' + hi.toFixed(2));
    }
    assert(worst < 0.1, `...and every approach carries its water evenly, at least Q/W per metre (q/(Q/W) ${info.join(', ')})`);
  }
}

//--- 9. the brink drawdown ---
{
  const floorAt = u => u < 50 ? 60 - 0.02 * u : (u < 66 ? 59 : (u < 67 ? 59 - 6 * (u - 66) : 53 - 0.01 * (u - 67)));
  const g = creek(floorAt), intents = { sources: [{ ...srcAt(6), discharge: 9.1 }] };
  const line = on => {
    const r = Solve.run({ grid: g, w: m, h: m, geom, intents, params: { routeWander: 0, brinkDrawdown: on, backwaterMaxM: 0 } });   //(the backwater rule also flattens it)
    const pts = [];
    for(let u = 50; u <= 65.5; u += 0.5){ const x = Math.round(ox + fx * u - 0.5), y = Math.round(oy + fy * u - 0.5), i = y * m + x;
      if(r.depth[i] > 0) pts.push({ u, lvl: M(r.level[i]), d: r.depth[i] }); }
    let rise = 0; for(let k = 1; k < pts.length; k++) rise = Math.max(rise, pts[k].lvl - pts[k - 1].lvl);
    return { pts, rise, lip: pts[pts.length - 1] };
  };
  const on = line(true), off = line(false);
  const yc = Math.cbrt(Math.pow(9.1 / (4 * Math.sqrt(9.1)), 2) / 9.81);
  assert(off.rise > 0.1, `(control) without it the flat approach piles water up downstream (rises ${off.rise.toFixed(2)} m)`);
  assert(on.rise < 0.02 && on.lip.d > 0.6 * yc && on.lip.d < 1.8 * yc,
         `the surface never rises toward the lip (${on.rise.toFixed(3)} m) and meets it near critical depth (${on.lip.d.toFixed(2)} m, yc ${yc.toFixed(2)}; last ${on.pts.slice(-6).map(p => p.u + ":" + p.d.toFixed(2)).join(" ")})`);
}

//--- 10. a site never cuts back into the site above it ---
//Two 7 m ledges 14 m apart on rough ground, 30 m3/s (a 22 m wet width, so a 22 m first approach).
//The roughness leaves the lower run's top more than a metre over the upper site's foot, so the
//two are not one staircase and the lower site is carved on its own. Its approach and blend ramp
//used to run back, level at ITS tread, through the pool, face and lip above (2026-11-10).
{
  const hsh = (x, y) => { const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return v - Math.floor(v); };
  const vn = (x, y) => { const ix = Math.floor(x), iy = Math.floor(y), ax = x - ix, ay = y - iy, u = ax * ax * (3 - 2 * ax), v = ay * ay * (3 - 2 * ay);
    return (hsh(ix, iy) * (1 - u) + hsh(ix + 1, iy) * u) * (1 - v) + (hsh(ix, iy + 1) * (1 - u) + hsh(ix + 1, iy + 1) * u) * v - 0.5; };
  const L = 60, L2 = 74;
  const floorAt = u => u < L ? 60 - 0.01 * u : u < L + 1 ? 59.4 - 6 * (u - L) : u < L2 ? 53.4 - 0.01 * (u - L - 1) : u < L2 + 1 ? 53.27 - 7 * (u - L2) : 46.3 - 0.01 * (u - L2);
  //(rough in grid coordinates: recover them from the creek frame)
  const extra = (u, v) => { const x = Math.round(ox + fx * u - fy * v - 0.5), y = Math.round(oy + fy * u + fx * v - 0.5); return 0.8 * (vn(x / 9, y / 9) + 0.5 * vn(x / 3.7, y / 3.7)); };
  //(breachDams and autoPondMinWidths off: with either the roughness between the ledges is cut
  //through, or its pocket runs as creek, and they link as one staircase, which is the better
  //outcome but not the case this guards)
  const R = solve(creek(floorAt, extra), { breachDams: false, autoPondMinWidths: 0 }, { sources: [{ ...srcAt(6), discharge: 30 }] });
  const S = R.c.fallSites.slice().sort((a, b) => b.level - a.level), top = S[0];
  assert(S.length === 2 && S[0].cascade !== S[1].cascade, `two ledges the roughness keeps apart are two sites (${desc(S)})`);
  const behind = cellsNear(top, -8, -1.5, 0.8 * top.halfW).map(c => M(R.g2[c.i]) - M(top.level));
  assert(behind.length > 50 && Math.min(...behind) > -0.5,
         `the lower site leaves the upper lip's approach alone (lowest ${Math.min(...behind).toFixed(2)} m under its tread over ${behind.length} cells)`);
  const bare = R.r2.waterfalls.filter(f => !f.site);
  assert(bare.length === 0 && R.hit === 2, `...so both falls drop over their own lip and no bare fall appears behind one (${bare.length} bare, ${R.hit} sited)`);
}

//--- 11. every site that carries water gets its fall ---
//A staircase's lower step whose own segment run() never found (merged into the step above), and a
//bare segment found 4 m back on a site's approach: both used to leave a carved lip with no entry,
//so a-water drew no waterfall there and the creek draped down the face as foam (sunken-shores,
//Dante 2026-11-11). Called directly, on hand-made sites.
{
  const site = (y, step) => ({ cascade: 0, step, steps: 2, x: 50, y, fx: 0, fy: 1, halfW: 3, wetWidth: 6, shoulder: 1.5, discharge: 2.7,
    level: 0.50 - 0.05 * step, below: 0.47 - 0.05 * step, drop: 3, approach: 5, landing: 1.2,
    pool: { x: 50, y: y + 1.2, radius: 3, kind: 'dug', depth: 0.9, level: 0.474 - 0.05 * step } });
  const A = site(50, 0), B = site(60, 1);
  const seg = (y, q) => ({ cx0: 50, cy0: y, h0: 0.5, cx1: 50, cy1: y + 1, h1: 0.47, widthM: 6, dischargeM3s: q, dropM: 3 });
  const W = 96, Q = new Float32Array(W * W);
  for(let y = 0; y < W; y++) Q[y * W + 50] = 2.7;
  const flow = { discharge: Q, w: W, h: W, minQ: 0.5 };
  //only the upper step's segment was found
  let falls = [seg(50, 2.7)];
  let hit = Solve.attachFallSites(falls, [A, B], 1, flow);
  assert(hit === 2 && falls.length === 2 && falls.every(f => f.site) && falls.some(f => f.site === B),
         `a step with no segment of its own still gets its fall (${falls.length} entries, ${falls.filter(f => f.site).length} sited)`);
  //a segment found back on the lower step's approach is that step's water, not a bare fall
  falls = [seg(50, 2.7), seg(56, 2.3)];
  hit = Solve.attachFallSites(falls, [A, B], 1, flow);
  assert(hit === 2 && falls.length === 2 && falls.every(f => f.site),
         `a segment on a site's approach belongs to the site (${falls.filter(f => !f.site).length} bare of ${falls.length})`);
  //the river has left the lower lip: no fall there
  const dry = new Float32Array(W * W); for(let y = 0; y < 56; y++) dry[y * W + 50] = 2.7;
  falls = [seg(50, 2.7)];
  hit = Solve.attachFallSites(falls, [A, B], 1, { discharge: dry, w: W, h: W, minQ: 0.5 });
  assert(hit === 1 && falls.length === 1 && falls[0].site === A, `a site whose lip carries no water gets none (${falls.length} entry)`);
  //the river crosses the lower lip OFF CENTRE (2 cells of its 3 to the side): still its water. Only
  //round the centre, checkerboard-islands' west fall lost its waterfall (2026-12-17).
  const off = dx => { const q = new Float32Array(W * W); for(let y = 0; y < W; y++) q[y * W + (y < 55 ? 50 : 50 + dx)] = 2.7; return q; };
  falls = [seg(50, 2.7)];
  hit = Solve.attachFallSites(falls, [A, B], 1, { discharge: off(2), w: W, h: W, minQ: 0.5 });
  assert(hit === 2 && falls.some(f => f.site === B), `a creek crossing a lip off its centre still gets the fall (${hit} sited)`);
  falls = [seg(50, 2.7)];
  hit = Solve.attachFallSites(falls, [A, B], 1, { discharge: off(8), w: W, h: W, minQ: 0.5 });
  assert(hit === 1 && !falls.some(f => f.site === B), `(control) a creek well beside the lip does not (${hit} sited)`);
  //a fall well away from any site stays bare
  falls = [seg(50, 2.7), Object.assign(seg(20, 1), { cx0: 20, cx1: 20 })];
  Solve.attachFallSites(falls, [A, B], 1, flow);
  assert(falls.filter(f => !f.site).length === 1, 'a fall away from every site is left as it was');
}

//--- 5. carveFallSites:false ---
{
  const floorAt = u => u < 70 ? 60 - 0.01 * u : (u < 71 ? 59.3 - 18 * (u - 70) : 41.3 - 0.01 * (u - 71));
  const R = solve(creek(floorAt), { carveFallSites: false }, { sources: [{ ...srcAt(6), discharge: 9.1 }] });
  assert(R.c.fallSites.length === 0 && R.hit === 0, 'carveFallSites:false carves no sites');
}
