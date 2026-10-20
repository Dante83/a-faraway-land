//check-route-export — can a road survive a compile?
//
//The bug this is the regression test for: a compiled build showed road-coloured, correctly
//carved ground with NO MESH on it. A route's paint is a texture op and its cut a terrain op,
//so both bake into the tile pyramids and ship for free; the mesh was live-rendered by the
//editor alone and had no exporter, no shipped modules and no reader. This file covers the
//data half of the fix — everything that can be checked without a GPU:
//
//  1. packSolve/unpackSolve round-trips a solve to within its stated rounding, so what a
//     build draws is the geometry the editor solved and not a re-derivation of it
//  2. a packed solve is JSON, and small
//  3. THE CARVE INVARIANT the runtime mesh depends on: under the road, the carved terrain
//     equals `y − carveDepthM`. RouteMeshBuilder reconstructs its base height from that
//     identity instead of sampling the live heightfield (which in a build answers from
//     whatever LOD has streamed in), so if rasterizeCarve ever writes a different profile,
//     every road in every build floats or sinks — and this is the check that says so.
//  4. RouteScene names every kit asset a route needs, or the build ships GLBs the manifest
//     never mentions and every kit piece silently resolves to null
//
//Run: node tests/test-paths/check-route-export.js   (exit 0 = all pass)

const { loadALand, loadSolver, loadMeshBuilder, mulberry32, ramp, gully, assert, approx } = require('./common');

const PS = loadSolver();

//A route with real shape in it: a curve that climbs a ramp and crosses a gully, so the solve
//carries grade limiting, several spans and non-trivial tangents.
function route(sampleHeight, params){
  return PS.solve({
    points: [{x: 0, y: 0, z: 0}, {x: 12, y: 0, z: 40}, {x: -6, y: 0, z: 90}, {x: 20, y: 0, z: 140}],
    curve: 'curve',
    sampleHeight: sampleHeight,
    params: Object.assign({widthM: 6, maxGradePct: 12}, params || {})
  });
}

console.log('--- packSolve/unpackSolve round trip ---');
{
  const sv = route(ramp(0.25, 5));
  const packed = PS.packSolve(sv);
  const back = PS.unpackSolve(packed);

  assert(!!back && back.n === sv.n, 'the sample count survives (' + sv.n + ')');
  assert(approx(back.length, sv.length, 1e-3), 'so does the arc length');

  //Frames are what the mesh builder actually reads — every vertex of every kit piece and
  //every strip row is placed through frameAt — so compare THOSE, not the raw arrays.
  let maxPos = 0, maxTan = 0, maxY = 0;
  for(let at = 0; at <= sv.length; at += 0.37){
    const a = PS.frameAt(sv, at), b = PS.frameAt(back, at);
    maxPos = Math.max(maxPos, Math.abs(a.x - b.x), Math.abs(a.z - b.z));
    maxY = Math.max(maxY, Math.abs(a.y - b.y));
    maxTan = Math.max(maxTan, Math.abs(a.tanX - b.tanX), Math.abs(a.tanZ - b.tanZ));
  }
  //Millimetre positions, 1e-4 tangents — the rounding packSolve documents, and both are far
  //below what the height pyramid or a 2 m sample spacing can resolve.
  assert(maxPos <= 1e-3, 'centerline position round-trips to the millimetre (max ' +
    maxPos.toFixed(6) + ' m)');
  assert(maxY <= 1e-3, 'the roadbed profile round-trips to the millimetre (max ' +
    maxY.toFixed(6) + ' m)');
  assert(maxTan <= 2e-4, 'tangents round-trip to 1e-4 (max ' + maxTan.toFixed(7) + ')');

  //Spans decide which stretch is deck, which is stairs, and where a kit changes pieces.
  assert(back.spans.length === sv.spans.length &&
         back.spans.every((s, i) => s.state === sv.spans[i].state &&
                                    approx(s.s0, sv.spans[i].s0) && approx(s.s1, sv.spans[i].s1)),
    'the span table survives intact (' + sv.spans.map(s => s.state).join('+') + ')');

  //params ride along because the builder reads widthM/sinkM/carveDepthM off the solve, and
  //unpack must refill defaults the same way solve() does — a missing carveDepthM would put
  //every road 8 cm into the air.
  assert(back.params.widthM === 6 && back.params.carveDepthM === sv.params.carveDepthM,
    'params round-trip through the defaults filler (widthM=' + back.params.widthM +
    ', carveDepthM=' + back.params.carveDepthM + ')');

  //It has to be a FILE, not a live object graph.
  const json = JSON.stringify(packed);
  const bytesPerMetre = json.length / sv.length;
  assert(JSON.parse(json).n === sv.n, 'it is JSON, and survives a round trip through it');
  assert(bytesPerMetre < 120, 'a route costs under 120 bytes per metre of road (got ' +
    bytesPerMetre.toFixed(0) + ' B/m over ' + sv.length.toFixed(0) + ' m) — the whole reason ' +
    'shipping the answer beats re-solving it is that the answer is small');
  //`ground` is an input record nothing downstream reads; packing it would be pure weight.
  assert(packed.ground === undefined, 'the pre-carve ground samples are NOT packed');
  assert(!!PS.unpackSolve(packed).ground,
    '...but frameAt().ground still answers (aliased to the roadbed) rather than NaN');
}

console.log('--- unpackSolve is null-safe ---');
{
  assert(PS.unpackSolve(null) === null, 'null in, null out');
  assert(PS.unpackSolve({}) === null, 'an empty object is refused, not half-built');
  assert(PS.packSolve(null) === null, 'and packing nothing yields nothing');
}

console.log('--- the carve invariant RouteMeshBuilder rebuilds from ---');
{
  const RMB = loadMeshBuilder();
  //Ground with a gully in it, so the route has both earthbound and (potentially) airborne
  //stretches — the invariant must hold on the former and must NOT be applied to the latter.
  const ground = gully(70, 30, 9, 20);
  //Run the invariant for BOTH signs of the surface offset. The sunken case is the historical
  //one; the raised case is the one that would silently pass if the builder still subtracted
  //carveDepthM, because a raised route's carveDepthM is 0 — the road would sit a full
  //offset BELOW its own bed in every compiled build and nothing here would notice.
  for(const params of [{surfaceOffsetM: -0.08}, {surfaceOffsetM: 0.15}]){
  const off = params.surfaceOffsetM;
  const label = off < 0 ? 'sunken' : 'raised';
  const sv = route(ground, Object.assign({widthM: 6, featherM: 2}, params));
  const carve = PS.rasterizeCarve(sv, {sampleHeight: ground, gridSpacing: 0.5});
  assert(!!carve && carve.w > 0, 'the ' + label + ' carve rasterizes (' + carve.w + '×' + carve.h + ' cells)');

  //Compare AT THE CELL CENTRES, not at the centerline. Reading the delta at the cell nearest
  //a centerline point and adding it to the ground under that POINT mixes two different
  //places, and across this gully's 0.6 m/m wall half a cell of that is 20 cm of pure sampling
  //error — which is the noise, not the signal. Each cell's own projection onto the centerline
  //is found by brute force here (81 samples; the solver bins them, we don't need to).
  const project = (wx, wz) => {
    let best = null;
    for(let i = 0; i < sv.n - 1; i++){
      const ax = sv.x[i], az = sv.z[i], dx = sv.x[i + 1] - ax, dz = sv.z[i + 1] - az;
      const len2 = dx * dx + dz * dz;
      let t = len2 > 1e-12 ? ((wx - ax) * dx + (wz - az) * dz) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + dx * t - wx, ez = az + dz * t - wz, d2 = ex * ex + ez * ez;
      if(!best || d2 < best.d2) best = {i, t, d2};
    }
    return {d: Math.sqrt(best.d2),
            y: sv.y[best.i] + (sv.y[best.i + 1] - sv.y[best.i]) * best.t,
            s: sv.s[best.i] + (sv.s[best.i + 1] - sv.s[best.i]) * best.t};
  };

  const fadeAt = PS.endFade(sv);
  const bridgeSpans = (sv.spans || []).filter(s => s.state === 'bridge');
  const onBridge = at => bridgeSpans.some(s => at >= s.s0 - 4 && at <= s.s1 + 4);

  //The compiled-build reconstruction, driven from Node against a packed→unpacked solve —
  //exactly the path RouteScene takes, offset included. Both ends get measured in the SAME
  //cell-centre loop below, because that is the only place the two are comparable.
  const base = RMB.baseSamplerForTest(PS.unpackSolve(PS.packSolve(sv)), null);

  let worst = 0, worstBuild = 0, checked = 0;
  for(let pz = 0; pz < carve.h; pz++){
    const wz = carve.originZ + (pz + 0.5) / carve.h * carve.spanZ;
    for(let px = 0; px < carve.w; px++){
      const wx = carve.originX + (px + 0.5) / carve.w * carve.spanX;
      const hit = project(wx, wz);
      //Strictly INSIDE the full-weight core: the shoulder is a smoothstep back to the
      //untouched ground and is not what the mesh sits on.
      if(hit.d > sv.params.widthM / 2 - 0.6) continue;
      if(onBridge(hit.s)) continue;         //a deck flies; the ground under it is untouched
      checked++;
      const carved = ground(wx, wz) + carve.delta[pz * carve.w + px];
      //The identity includes the END FADE: rasterizeCarve scales its whole delta by it, so
      //within endFadeM of an open route's ends the bed rises back toward untouched ground.
      worst = Math.max(worst, Math.abs(carved - (hit.y + off * (fadeAt ? fadeAt(hit.s) : 1))));
      //...and what the BUILDER thinks the bed is at that same cell's arc position. Read it
      //through the cell's own projection for the reason spelled out above the projector: a
      //centerline sample and the cell nearest it are two different places, and on this
      //gully's wall the difference is ~9 cm of pure sampling error that has nothing to do
      //with whether the two formulas agree.
      worstBuild = Math.max(worstBuild, Math.abs(base(hit.s) - carved));
    }
  }
  assert(checked > 200, 'sampled the ' + label + ' road surface in earnest (' + checked + ' cells)');
  assert(worst < 1e-3,
    'off a deck, the CARVED ' + label + ' ground is EXACTLY the roadbed PLUS surfaceOffsetM (' +
    off.toFixed(2) + ' m, max deviation ' + worst.toFixed(6) + ' m).');
  //THIS is the check that pins the two ends together. The one above only compares the carve
  //against a restatement of its own formula, so it still passes when the builder drifts;
  //this one drives the real RouteMeshBuilder and fails when only one side changes.
  assert(worstBuild < 1e-3,
    'and RouteMeshBuilder rebuilds that exact bed from the packed solve alone (' + label +
    ', max deviation ' + worstBuild.toFixed(6) + ' m). rasterizeCarve and _baseSampler are ONE ' +
    'identity read from two ends — with no live ground sampler, which is every compiled ' +
    'build, a change to one and not the other floats or sinks every road by the difference.');
  }
}

console.log('--- RouteScene names the kit assets ---');
{
  const RS = loadALand(['runtime/objects/RouteScene.js']).runtime.RouteScene;
  const routes = [
    {pathId: 'r1', placements: [{assetId: 'deck', s: 1}, {assetId: 'deck', s: 4},
                                {assetId: 'rail', s: 4}]},
    {pathId: 'r2', placements: [{assetId: 'rail', s: 2}]},
    {pathId: 'r3', placements: null}                     //a texture-strip-only road
  ];
  const ids = RS.assetIds(routes).sort();
  assert(ids.join(',') === 'deck,rail',
    'every referenced kit asset is named exactly once (got ' + ids.join(',') + ') — the ' +
    'build copies the whole GLB library but downloads only what the manifest names, so a ' +
    'kit piece missing from it resolves to null and the bridge has no deck');
  assert(RS.assetIds([]).length === 0 && RS.assetIds(null).length === 0,
    'no routes, no assets — and no throw');
  assert(RS.assetIds([{pathId: 'r3', placements: null}]).length === 0,
    'a route with no kit at all contributes nothing');
}

//The deterministic kit walk the compiler runs at build time must be reproducible from the
//stored seed — that is the whole reason placements can be resolved once and shipped.
console.log('--- the kit walk the compiler ships is deterministic ---');
{
  const sv = route(ramp(0.1, 5));
  const kit = {surface: {repeat: [{key: 'a', lenM: 4, weight: 1}, {key: 'b', lenM: 6, weight: 2}]}};
  const walk = seed => PS.layoutKit(sv, kit, {gapM: 0.2, rand: mulberry32(seed)})
    .map(p => p.key + '@' + p.s.toFixed(3)).join(',');
  assert(walk(1234) === walk(1234),
    'the same seed lays the same pieces at the same arc positions — so the compiler can ' +
    'resolve the walk ONCE and ship the result instead of shipping the kit');
  assert(walk(1234) !== walk(9876), '...and a different seed really does lay a different road');
}

console.log('--- the edge-blend ground a build ships ---');
{
  //A build has no live ground at load, so compile ships the ground across each blended route's
  //flanks (RouteMeshBuilder.edgeProfile) and the build blends toward that. The strip must hand
  //back the ground it was sampled from — to the centimetre it is stored at — wherever a flank
  //vertex can ask, along a curve and across the seam of a loop.
  const RMB = loadMeshBuilder();
  const ground = (x, z) => 10 + 0.12 * x + 2 * Math.sin(z / 9);   //cross-slope + rolling
  const pts = [];
  for(let i = 0; i < 10; i++){ const a = i / 10 * 2 * Math.PI; pts.push({ x: 300 + 60 * Math.cos(a), y: 0, z: 300 + 60 * Math.sin(a) }); }
  const sv = PS.solve({ points: pts, curve: 'curve', closed: true, sampleHeight: ground, params: { widthM: 2 } });
  const offs = [-2.0, -1.8, -1.6, -1.4, -1.2, 1.2, 1.4, 1.6, 1.8, 2.0];
  const prof = RMB.edgeProfile(sv, offs, ground);
  const at = RMB._edgeProfileSampler(prof, sv);
  let worst = 0, n = 0;
  for(let s = 0; s < sv.length; s += 0.7){
    for(const lat of [-1.9, -1.5, -1.25, 1.3, 1.75, 1.95]){
      const f = PS.frameAt(sv, s), want = ground(f.x + f.rightX * lat, f.z + f.rightZ * lat), got = at(s, lat);
      worst = Math.max(worst, Math.abs(got - want)); n++;
    }
  }
  assert(worst < 0.06, `the shipped strip reproduces the ground across the flanks (worst ${worst.toFixed(3)} m over ${n} samples)`);
  const fs0 = at(1, 1.6), fsWrap = at(sv.length + 1, 1.6);
  assert(Math.abs(fs0 - fsWrap) < 1e-9, 'a loop wraps the strip across its seam');
  assert(isNaN(at(10, 0)) && isNaN(at(10, 2.5)), 'outside the shipped bands the answer is NaN (no blend), never invented');
  assert(prof.h.every((v) => v === null || Number.isInteger(v)), 'stored as integer cm');
}

if(process.exitCode) console.error('check-route-export: FAILURES');
else console.log('check-route-export: all ok');
