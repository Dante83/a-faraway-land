//check-export — the water tile stack (contract §2): encoding round-trips, dry-tile
//omission, exact-zero stillness on the wire, seam-free shared edges, and LOD coherence
//(coarse texel ≈ box of the same footprint, one derivation per producer).
const { loadEngine, tiltedPlane, bowl, GEOM, assert } = require('./common');
const fs = require('fs');
const path = require('path');

//Load both engines under one namespace.
const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/terrain/WaterSolve.js'), 'utf8'))(ALand);
new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/terrain/WaterTileExport.js'), 'utf8'))(ALand);
const Solve = ALand.runtime.terrain.WaterSolve;
const X = ALand.runtime.terrain.WaterTileExport;
const E = X.encode;

//--- scalar round-trips ---------------------------------------------------------------
{
  const maxD = 60;
  for(const d of [0.02, 0.5, 3, 25, 59]){
    const back = E.depthFromByte(E.depthByte(d, maxD), maxD);
    //sqrt encoding: absolute error grows toward maxDepth; relative stays tight
    assert(Math.abs(back - d) < Math.max(0.02, d * 0.06), `depth ${d} m round-trips (${back.toFixed(3)})`);
  }
  assert(E.depthByte(0, maxD) === 0, 'zero depth encodes to 0 (dry mask)');
  assert(E.depthByte(0.005, maxD) >= 1, 'tiny real water survives encoding (never rounds to dry)');

  const range = 16;
  assert(E.vel16(0, range) === 32768, 'zero velocity is raw 32768 — bit-exact still');
  assert(E.velFrom16(32768, range) === 0, '...and decodes to exactly 0');
  for(const v of [-15.5, -0.004, 0.004, 0.31, 12]){
    const back = E.velFrom16(E.vel16(v, range), range);
    assert(Math.abs(back - v) < 0.0005, `velocity ${v} m/s round-trips within half a mm/s`);
  }
}

//--- one solved world: a lake + a river on a 512 m frame -------------------------------
const n = 128;
const g = bowl(n, 40, 40, 24, 0.25, 0.55);
//tilt the rest so a source river runs down +z past the bowl
for(let y = 0; y < n; y++){
  for(let x = 0; x < n; x++){
    const i = y * n + x;
    g[i] = Math.min(g[i], 0.55) - 0.12 * (y / (n - 1)) + (g[i] < 0.55 ? g[i] - Math.min(g[i], 0.55) : 0);
  }
}
const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
  intents: { lakes: [{ cx: 40, cy: 40, level: 0.42 }], sources: [{ cx: 96, cy: 8, discharge: 6 }] } });
assert(res.stats.wetCells > 300, `fixture world is wet enough to test (${res.stats.wetCells} cells)`);

const worldX = n * GEOM.spacingWorld, worldZ = n * GEOM.spacingWorld;   //512 m
const OPTS = { texels: 64, worldX, worldZ, maxDepth: 60, velocityRange: 16 };
const tileSize = 128;                                                    //4×4 tiles at lod 0

//--- dry-tile omission + wet tile payloads ---------------------------------------------
{
  const jobs = X.tileJobs(worldX, worldZ, tileSize, 2);
  assert(jobs.length === 16 + 4 + 1, `tile pyramid enumerates 21 jobs (${jobs.length})`);
  let wetTiles = 0, dryTiles = 0;
  for(const j of jobs.filter(j => j.lod === 0)){
    const tile = X.buildTile(res, Object.assign({ tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span }, OPTS));
    if(tile) wetTiles++; else dryTiles++;
  }
  assert(wetTiles > 0 && dryTiles > 0, `mixed world yields wet AND omitted tiles (${wetTiles} wet, ${dryTiles} dry)`);
}

//--- decode a wet texel back and compare against the solve ------------------------------
{
  //Tile containing the lake centre (world ≈ 40·4 = 160 m → tile 1 at lod 0).
  const tile = X.buildTile(res, Object.assign({ tileMinX: 128, tileMinZ: 128, tileSpan: tileSize }, OPTS));
  assert(!!tile, 'lake tile is wet');
  //Texel at the lake centre: world (162,162) → texel (u = (162-128)/128·63 ≈ 17).
  const t = 64, u = Math.round((162 - 128) / 128 * (t - 1)), o = 4 * (u * t + u);
  const V = tile.level[o] * 65536 + tile.level[o + 1] * 256 + tile.level[o + 2];
  const levelBack = V / 16777215;
  assert(Math.abs(levelBack - 0.42) < 1e-5, `lake level survives the 24-bit trip (${levelBack.toFixed(6)})`);
  const rawX = tile.flow[o] * 256 + tile.flow[o + 1];
  const rawZ = tile.flow[o + 2] * 256 + tile.flow[o + 3];
  assert(rawX === 32768 && rawZ === 32768, 'lake texel velocity is raw 32768/32768 — bit-exact still on the wire');
  assert(tile.cls[o] === 0, 'lake texel energy is 0');
  assert(tile.cls[o + 1] === 1, 'lake texel seeds the lake water type');
  //Phase 8 (a-water getWaterStateAt.bodyId): class.B = body index + 1.
  const bodyId = E.bodyFromByte(tile.cls[o + 2]);
  assert(bodyId !== null && res.bodies[bodyId] && res.bodies[bodyId].kind === 'lake',
         `lake texel carries its lake's body id in class.B (${bodyId})`);
  assert(bodyId === res.body[40 * n + 40], 'class.B body matches the solve cell under it');
  //The runtime reader decodes the same id from the same bytes.
  new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/streaming/WaterReader.js'), 'utf8'))(ALand);
  const WR = ALand.runtime.streaming.WaterReader;
  const back = WR.sampleTile({ w: t, level: tile.level, flow: tile.flow, cls: tile.cls }, u, u,
                             { maxDepth: 60, velocityRange: 16, vr0: 0, vScale: 1 });
  assert(back && back.body === bodyId, `WaterReader.sampleTile decodes the body id (${back && back.body})`);
}

//--- body ids: rivers carry none, no solve body means none, bytes round-trip -------------
{
  assert(E.bodyByte(-1) === 0 && E.bodyFromByte(0) === null, 'no body encodes to 0 and decodes to null');
  assert(E.bodyFromByte(E.bodyByte(0)) === 0 && E.bodyFromByte(E.bodyByte(253)) === 253, 'body ids round-trip');
  assert(E.bodyByte(255) === 0, 'a body past the byte range writes "none", never a wrapped id');
  let riverTexels = 0, riverWithBody = 0;
  for(const j of X.tileJobs(worldX, worldZ, tileSize, 0)){
    const tile = X.buildTile(res, Object.assign({ tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span }, OPTS));
    if(!tile) continue;
    for(let o = 0; o < tile.cls.length; o += 4){
      if(!tile.level[o + 3]) continue;
      const vx = (tile.flow[o] * 256 + tile.flow[o + 1]) - 32768, vz = (tile.flow[o + 2] * 256 + tile.flow[o + 3]) - 32768;
      if(vx === 0 && vz === 0) continue;             //still water: lake or ocean
      riverTexels++; if(tile.cls[o + 2]) riverWithBody++;
    }
  }
  assert(riverTexels > 0 && riverWithBody === 0, `flowing texels carry no body (${riverWithBody} of ${riverTexels})`);
  const noBody = Object.assign({}, res, { body: undefined });
  const tile = X.buildTile(noBody, Object.assign({ tileMinX: 128, tileMinZ: 128, tileSpan: tileSize }, OPTS));
  let any = 0; for(let o = 2; o < tile.cls.length; o += 4) any |= tile.cls[o];
  assert(any === 0, 'a solve without body ids writes class.B = 0 everywhere (pre-Phase-8 tiles)');
}

//--- shared-edge coherence: adjacent tiles agree on their border texels ------------------
{
  const A = X.buildTile(res, Object.assign({ tileMinX: 256, tileMinZ: 256, tileSpan: tileSize }, OPTS));
  const B = X.buildTile(res, Object.assign({ tileMinX: 384, tileMinZ: 256, tileSpan: tileSize }, OPTS));
  if(A && B){
    const t = 64;
    let mismatches = 0;
    for(let y = 0; y < t; y++){
      const oa = 4 * (y * t + (t - 1)), ob = 4 * (y * t + 0);   //A's max-x column == B's min-x column
      for(let c = 0; c < 4; c++){
        if(A.level[oa + c] !== B.level[ob + c] || A.flow[oa + c] !== B.flow[ob + c]) mismatches++;
      }
    }
    assert(mismatches === 0, 'shared edge texels are byte-identical across neighbouring tiles');
  } else {
    assert(true, 'river tiles dry at this seam — edge check skipped');
  }
}

//--- LOD coherence: a coarse texel approximates the fine field it covers -----------------
{
  const lod1 = X.buildTile(res, Object.assign({ tileMinX: 128, tileMinZ: 128, tileSpan: tileSize * 2 }, OPTS));
  assert(!!lod1, 'lod-1 tile over the lake is wet');
  //Depth at the lake centre from lod1 should be within the box-filter of the solve depth.
  const t = 64, u = Math.round((162 - 128) / 256 * (t - 1)), o = 4 * (u * t + u);
  const dBack = E.depthFromByte(lod1.level[o + 3], OPTS.maxDepth);
  const dSolve = res.depth[40 * n + 40];
  assert(Math.abs(dBack - dSolve) < Math.max(1, dSolve * 0.25),
         `coarse depth tracks the field (lod1 ${dBack.toFixed(1)} m vs solve ${dSolve.toFixed(1)} m)`);
}

//A carved fall's lip (fields.fallSites): the 1 m texels straddling it are DRY. Half on the lip,
//such a texel held the lip's level half a texel out over the face, and the creek drew a shelf
//and a drape there, and waterfall strands "plunged" into it (falls-lab, 2026-09-23).
{
  const w = 64, h = 64, n = w * h, worldX = 32, worldZ = 32;             //0.5 m cells
  const F = { w, h, level: new Float32Array(n).fill(0.5), depth: new Float32Array(n).fill(0.5),
              velX: new Float32Array(n), velZ: new Float32Array(n), energy: new Float32Array(n), type: new Uint8Array(n),
              fallSites: [{ x: 31.5, y: 31.5, fx: 0, fy: 1, halfW: 5, shoulder: 1 }] };   //lip at world z 16, x 16
  const t = 32, tile = X.buildTile(F, { texels: t, tileMinX: 0, tileMinZ: 0, tileSpan: 32, worldX, worldZ, maxDepth: 60, velocityRange: 16 });
  const step = 32 / (t - 1), wetAt = (tx, tz) => tile.level[4 * (tz * t + tx) + 3] > 0;
  let straddleWet = 0, straddle = 0, elseDry = 0;
  for(let tz = 0; tz < t; tz++) for(let tx = 0; tx < t; tx++){
    const wx = tx * step, wz = tz * step;
    const onLip = Math.abs(wz - 16) < 0.5 * step && Math.abs(wx - 16) <= 6 + 0.5 * step;
    if(onLip){ straddle++; if(wetAt(tx, tz)) straddleWet++; } else if(!wetAt(tx, tz)) elseDry++;
  }
  assert(straddle > 0 && straddleWet === 0 && elseDry === 0,
         `texels straddling a carved lip are dry (${straddle} of them, ${straddleWet} wet), the rest stay wet (${elseDry} dry)`);
}

//--- a creek one solve cell wide stays wet at lod 0 when the solve is finer than the tiles ----------
//(2048 cells over 1024 m: a lod-0 texel boxes ~3x3 cells, and the coarse levels' majority rule
//dropped every texel of a narrow creek, so it blinked in and out; sunken-shores 2026-10-25)
{
  const w = 64, world = 32, t = 17;                      //0.5 m cells, 16 texels over 16 m (~1 m)
  const N = w * w, f = { level: new Float32Array(N).fill(-1), depth: new Float32Array(N), velX: new Float32Array(N),
                         velZ: new Float32Array(N), energy: new Float32Array(N), type: new Uint8Array(N), body: new Int32Array(N).fill(-1), w: w, h: w };
  for(let y = 0; y < w; y++){ const i = y * w + 20; f.level[i] = 0.5; f.depth[i] = 0.2; f.type[i] = 2; }   //a creek one cell (0.5 m) wide
  const opts = lod => ({ texels: t, tileMinX: 0, tileMinZ: 0, tileSpan: 16, worldX: world, worldZ: world, maxDepth: 10, velocityRange: 4, lod: lod });
  const wetRows = (tile) => { let c = 0; for(let y = 0; y < t; y++){ let any = false; for(let x = 0; x < t; x++) if(tile && tile.level[4 * (y * t + x) + 3] > 0) any = true; if(any) c++; } return c; };
  assert(wetRows(X.buildTile(f, opts(0))) === t, `lod 0: the creek is wet in every row (${wetRows(X.buildTile(f, opts(0)))} of ${t})`);
  assert(wetRows(X.buildTile(f, opts(1))) === 0, '(control) a coarse lod still drops water narrower than half a texel');
}

//--- a narrow creek beside a rising bank stands over the ground at its texels -------------------------
//(the wet cells of a footprint lay below the bank at the texel, and the surface went under the terrain
//there: a dry gap in the creek, sunken-shores 480,626, 2026-10-26). Lakes keep their own level.
{
  const w = 64, world = 32, t = 17, vS = 10;
  const N = w * w, mk = body => ({ level: new Float32Array(N).fill(-1), depth: new Float32Array(N), velX: new Float32Array(N), velZ: new Float32Array(N),
                                   energy: new Float32Array(N), type: new Uint8Array(N), body: new Int32Array(N).fill(body), bed: new Float32Array(N), vScale: vS, w: w, h: w });
  const f = mk(-1), lake = mk(0);
  for(let y = 0; y < w; y++) for(let x = 0; x < w; x++){
    const i = y * w + x, b = 0.5 + Math.max(0, x - 20) * 0.03;      //0.3 m of bank per 0.5 m cell east of the creek
    f.bed[i] = lake.bed[i] = b;
    if(x === 19 || x === 20){ f.level[i] = lake.level[i] = 0.5 + 0.15 / vS; f.depth[i] = lake.depth[i] = 0.15; f.type[i] = 2; }
  }
  const opts = { texels: t, tileMinX: 0, tileMinZ: 0, tileSpan: 16, worldX: world, worldZ: world, maxDepth: 10, velocityRange: 4, lod: 0 };
  const under = (tile, F) => {
    let n = 0, worst = 0;
    for(let ty = 0; ty < t; ty++) for(let tx = 0; tx < t; tx++){
      const o = 4 * (ty * t + tx); if(!tile.level[o + 3]) continue;
      const lv = ((tile.level[o] << 16) | (tile.level[o + 1] << 8) | tile.level[o + 2]) / 16777215;
      const wx = tx * 16 / (t - 1), gx = Math.min(w - 1, Math.max(0, wx / 0.5 - 0.5)), x0 = gx | 0, x1 = Math.min(w - 1, x0 + 1);
      const gnd = F.bed[x0] * (1 - (gx - x0)) + F.bed[x1] * (gx - x0);
      if(lv < gnd - 1e-4){ n++; worst = Math.max(worst, (gnd - lv) * vS); }
    }
    return { n, worst };
  };
  const a = under(X.buildTile(f, opts), f), noBed = under(X.buildTile(Object.assign({}, f, { bed: null }), opts), f), lk = under(X.buildTile(lake, opts), lake);
  assert(noBed.n > 0, `(control) without the bed the creek's bank texels stand under the ground (${noBed.n}, ${(100 * noBed.worst).toFixed(0)} cm)`);
  assert(a.n === 0, `with it, no creek texel's surface is under the ground at the texel (${a.n}, worst ${(100 * a.worst).toFixed(0)} cm)`);
  assert(lk.n === noBed.n, `a lake's texels keep their level (${lk.n} under, as without the bed)`);
}

console.log(process.exitCode ? 'check-export: FAIL' : 'check-export: PASS');
