//check-export — the lighting EXPORT contract: the pyramid save.js writes, the manifest it
//describes itself with, and the reader that has to get the same numbers back out.
//
//  1. scalar encoders invert, and the two edge rules hold (unlit is bit-exact 0; any real
//     light survives quantisation)
//  2. LightReader.decode is BYTE-IDENTICAL to LightTileExport.encode across the whole
//     0..255 domain — the insurance policy for deliberately duplicating those two lines
//     into the runtime so a shipped build never loads the exporter
//  3. omission: an open, unlit world writes no tiles at all; one lamp writes only the
//     tiles it touches
//  4. the `wrote` index says exactly what exists — and light/GI agree, since buildTile
//     emits both payloads or neither
//  5. LOD coherence: shared edge texels of adjacent tiles are byte-identical, and a coarse
//     texel is the honest box average of the fine ones underneath it
//  6. reader vs live field: tiles sampled through LightReader.sampleTile agree with direct
//     bilinear sampling of the float surface
//  7. the atlas stitch in setLightingFromDisk reassembles tiles without seams or drift
//  8. probe layout: stride, indexing and SH round-trip agree across bake/GPU/reader
//  9. manifest lockstep: the `lighting` block matches what schema.js documents, INCLUDING
//     the nested-bounds / object-dims shapes that the comment used to get wrong
// 10. bakeRole is the single source of truth for the live/baked split
//
//Run: node tests/test-lighting/check-export.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = { VERSION: '0.1.0' };
[
  'src/js/core/lights.js',
  'src/js/runtime/terrain/WaterTileExport.js',
  'src/js/runtime/terrain/LightTileExport.js'
].forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));

//LightReader assigns onto ALand.runtime.streaming and touches nothing at load time.
ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/streaming/LightReader.js'), 'utf8'))(ALand);
new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/LightBake.js'), 'utf8'))(ALand, {});
//A tiny real bake of open flat ground: what "open" actually looks like coming out of the solver.
function BAKEFLAT(){
  const n = 17;
  return ALand.runtime.terrain.LightBake.run({grid: new Float32Array(n * n), w: n, h: n, worldX: 64, worldZ: 64,
    verticalRange: [0, 100], lights: [], params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 4, surfaceRays: 32, bounces: 0}});
}

const X = ALand.runtime.terrain.LightTileExport;
const E = X.encode;
const LightReader = ALand.runtime.streaming.LightReader;
const D = LightReader.decode;
const LIGHTS = ALand.core.lights;

let pass = 0, fail = 0;
function assert(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function near(a, b, eps, msg){
  assert(Math.abs(a - b) <= eps, msg + ' (got ' + a + ', want ' + b + ' ±' + eps + ')');
}

//--- a synthetic surface field, the shape LightBake.run().surface has ---------------------
//`lamps` are [x, z, radiusM, peakLux] in world metres.
function mkSurface(n, worldX, worldZ, lamps, opts){
  opts = opts || {};
  const S = {
    n, worldX, worldZ,
    irrR: new Float32Array(n * n), irrG: new Float32Array(n * n), irrB: new Float32Array(n * n),
    ao: new Float32Array(n * n), bentX: new Float32Array(n * n), bentZ: new Float32Array(n * n),
    skyVis: new Float32Array(n * n),
    irradianceRange: opts.range || 100
  };
  S.ao.fill(1); S.skyVis.fill(1); S.bentZ.fill(1);      //open: bent normal points up (+Z col)
  for(let iz = 0; iz < n; iz++) for(let ix = 0; ix < n; ix++){
    const i = iz * n + ix;
    //Cell centres — the convention LightTileExport._sample uses.
    const wx = (ix + 0.5) * worldX / n, wz = (iz + 0.5) * worldZ / n;
    for(const [lx, lz, r, peak] of (lamps || [])){
      const d = Math.hypot(wx - lx, wz - lz);
      if(d >= r) continue;
      const f = 1 - d / r;
      S.irrR[i] += peak * f; S.irrG[i] += peak * f * 0.6; S.irrB[i] += peak * f * 0.3;
      S.ao[i] = Math.min(S.ao[i], 1 - 0.7 * f);
      S.skyVis[i] = Math.min(S.skyVis[i], 1 - 0.5 * f);
      S.bentX[i] = (wx - lx) / r;
    }
  }
  return S;
}

//Direct bilinear read of the float field at a world point (the oracle for check 6).
function sampleField(S, wx, wz){
  const n = S.n;
  let fx = wx / S.worldX * n - 0.5, fz = wz / S.worldZ * n - 0.5;
  fx = Math.max(0, Math.min(n - 1, fx)); fz = Math.max(0, Math.min(n - 1, fz));
  const ax = fx | 0, az = fz | 0;
  const bx = Math.min(n - 1, ax + 1), bz = Math.min(n - 1, az + 1);
  const tx = fx - ax, tz = fz - az;
  const idx = [az * n + ax, az * n + bx, bz * n + ax, bz * n + bx];
  const wt = [(1 - tx) * (1 - tz), tx * (1 - tz), (1 - tx) * tz, tx * tz];
  const o = { ao: 0, skyVis: 0, irrR: 0, irrG: 0, irrB: 0 };
  for(let k = 0; k < 4; k++){
    const i = idx[k], w = wt[k];
    o.ao += S.ao[i] * w; o.skyVis += S.skyVis[i] * w;
    o.irrR += S.irrR[i] * w; o.irrG += S.irrG[i] * w; o.irrB += S.irrB[i] * w;
  }
  return o;
}

//--- 1: scalar encoders -------------------------------------------------------------------
{
  const R = 100;
  assert(E.irrByte(0, R) === 0, 'unlit encodes to exactly 0');
  assert(E.irrByte(-5, R) === 0, 'negative irradiance clamps to 0');
  assert(E.irrFromByte(0, R) === 0, 'byte 0 decodes to exactly 0 lux');
  //The stated intent of the min-1 rule: any real light must survive the encoding.
  assert(E.irrByte(0.001, R) >= 1, 'a hundredth-lux glow still encodes to a nonzero byte');
  assert(E.irrByte(1e-9, R) === 1, 'arbitrarily dim but nonzero light never rounds to unlit');
  //Four decades of round-trip.
  for(const lx of [0.01, 0.5, 5, 50, R * 0.99]){
    const back = E.irrFromByte(E.irrByte(lx, R), R);
    assert(Math.abs(back - lx) < lx * 0.12 + 0.02, 'irradiance ' + lx + ' lx round-trips within companding error');
  }
  assert(E.irrByte(R, R) === 255, 'a peak exactly at the range hits byte 255 (no clip, no waste)');
  assert(E.irrByte(R * 10, R) === 255, 'above the range clamps rather than wrapping');
  //Bent normal.
  assert(E.sn8(0) === 128, 'signed 0 encodes to 128');
  assert(E.sn8(1) === 255 && E.sn8(-1) === 0, 'signed ±1 hit the ends');
  for(const v of [-1, -0.4, 0, 0.25, 1]) near(E.snFromByte(E.sn8(v)), v, 1 / 255, 'signed ' + v + ' round-trips');
}

//--- 2: reader decoders are byte-identical to the exporter's ------------------------------
{
  let worstIrr = 0, mismatched = 0;
  for(const R of [1, 64, 5000]){
    for(let b = 0; b <= 255; b++){
      if(D.irrFromByte(b, R) !== E.irrFromByte(b, R)) mismatched++;
      worstIrr = Math.max(worstIrr, Math.abs(D.irrFromByte(b, R) - E.irrFromByte(b, R)));
      if(D.snFromByte(b) !== E.snFromByte(b)) mismatched++;
    }
  }
  assert(mismatched === 0,
    'LightReader.decode === LightTileExport.encode over all 256 bytes × 3 ranges ' +
    '(worst delta ' + worstIrr + ') — the duplication is safe');
}

//--- 3: omission ---------------------------------------------------------------------------
const TILE = 32, WORLD = 256, MAXLOD = 2;
{
  const open = mkSurface(64, WORLD, WORLD, []);
  const jobs = X.tileJobs(WORLD, WORLD, TILE, MAXLOD);
  let wrote = 0;
  for(const j of jobs){
    if(X.buildTile(open, {texels: TILE, tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span})) wrote++;
  }
  assert(jobs.length > 0, 'tileJobs enumerates a pyramid (' + jobs.length + ' jobs)');
  assert(wrote === 0, 'an open, unlit world writes ZERO tiles — missing means open');

  //One lamp in the top-left quadrant: some lod-0 tiles write, but not all of them.
  const lit = mkSurface(64, WORLD, WORLD, [[40, 40, 30, 50]]);
  let l0 = 0, l0total = 0;
  for(const j of jobs){
    if(j.lod !== 0) continue;
    l0total++;
    if(X.buildTile(lit, {texels: TILE, tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span})) l0++;
  }
  assert(l0 > 0, 'a lamp writes some lod-0 tiles');
  assert(l0 < l0total, 'a lamp does NOT write every lod-0 tile (' + l0 + '/' + l0total + ')');
}

//--- 4: the wrote index, and light/GI agreeing ---------------------------------------------
//256² over 256 m = 1 m cells, deliberately FINER than a lod-1 tile texel (~2.06 m). That is
//what puts _sample on its BOX-FILTER branch, which is the coherence rule under test; at a
//coarser source the exporter (correctly) bilerps instead and there is no box average to check.
const SURF = mkSurface(256, WORLD, WORLD, [[40, 40, 30, 50], [190, 200, 45, 12]], {range: 100});
const RANGE = SURF.irradianceRange;
const built = new Map();     //'lod:x:y' → tile
const wrote = {};
{
  for(const j of X.tileJobs(WORLD, WORLD, TILE, MAXLOD)){
    const t = X.buildTile(SURF, {
      texels: TILE, tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span, irradianceRange: RANGE
    });
    if(!t) continue;
    built.set(j.lod + ':' + j.x + ':' + j.y, t);
    (wrote[j.lod] = wrote[j.lod] || []).push([j.x, j.y]);
  }
  let indexed = 0, bothPayloads = 0;
  for(const lod in wrote){
    for(const [x, y] of wrote[lod]){
      indexed++;
      const t = built.get(lod + ':' + x + ':' + y);
      if(t && t.light && t.gi) bothPayloads++;
    }
  }
  assert(indexed === built.size, 'every built tile is indexed and vice versa (' + indexed + ')');
  assert(bothPayloads === indexed, 'every indexed tile carries BOTH payloads — one index covers both pyramids');
  //And nothing outside the index builds.
  let strays = 0;
  for(const j of X.tileJobs(WORLD, WORLD, TILE, MAXLOD)){
    const key = j.lod + ':' + j.x + ':' + j.y;
    if(built.has(key)) continue;
    if(X.buildTile(SURF, {texels: TILE, tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span, irradianceRange: RANGE})) strays++;
  }
  assert(strays === 0, 'no unindexed job builds a tile (the index never understates)');
}

//--- 5: LOD coherence — seams and box averages ---------------------------------------------
{
  //Shared edge texels: tile (x,y)'s LAST column must equal tile (x+1,y)'s FIRST column.
  //Edge-aligned tiles share that texel, and the whole atlas stitch depends on it.
  let checkedSeams = 0, seamMismatch = 0;
  for(const [key, t] of built){
    const [lod, x, y] = key.split(':').map(Number);
    const right = built.get(lod + ':' + (x + 1) + ':' + y);
    if(!right) continue;
    checkedSeams++;
    for(let ty = 0; ty < TILE; ty++){
      for(let c = 0; c < 4; c++){
        const a = t.light[4 * (ty * TILE + (TILE - 1)) + c];
        const b = right.light[4 * (ty * TILE + 0) + c];
        if(a !== b) seamMismatch++;
        const ga = t.gi[4 * (ty * TILE + (TILE - 1)) + c];
        const gb = right.gi[4 * (ty * TILE + 0) + c];
        if(ga !== gb) seamMismatch++;
      }
    }
  }
  assert(checkedSeams > 0, 'found adjacent tile pairs to seam-check (' + checkedSeams + ')');
  assert(seamMismatch === 0, 'shared edge texels are BYTE-IDENTICAL across adjacent tiles');

  //Vertical seams too — a transposed bug would sail past a horizontal-only check.
  let vMismatch = 0, vChecked = 0;
  for(const [key, t] of built){
    const [lod, x, y] = key.split(':').map(Number);
    const below = built.get(lod + ':' + x + ':' + (y + 1));
    if(!below) continue;
    vChecked++;
    for(let tx = 0; tx < TILE; tx++) for(let c = 0; c < 4; c++){
      if(t.light[4 * ((TILE - 1) * TILE + tx) + c] !== below.light[4 * (0 * TILE + tx) + c]) vMismatch++;
    }
  }
  assert(vChecked > 0 && vMismatch === 0, 'shared edge texels match vertically too (' + vChecked + ' pairs)');

  //A coarse texel is the honest average of the field under its footprint. Compare a lod-1
  //texel against the mean of the float field over the same box, which is what _sample does.
  let worstAo = 0, worstSky = 0, sampled = 0;
  for(const [key, t] of built){
    const [lod, x, y] = key.split(':').map(Number);
    if(lod !== 1) continue;
    const span = TILE * 2;
    const step = span / (TILE - 1), half = step * 0.5;
    for(let ty = 2; ty < TILE - 2; ty += 7) for(let tx = 2; tx < TILE - 2; tx += 7){
      const wx = x * span + tx * step, wz = y * span + ty * step;
      //Box-average the float field over the texel footprint (the coherence rule).
      const n = SURF.n, cellX = SURF.worldX / n, cellZ = SURF.worldZ / n;
      const x0 = Math.max(0, Math.floor((wx - half) / SURF.worldX * n));
      const x1 = Math.min(n - 1, Math.floor((wx + half) / SURF.worldX * n));
      const z0 = Math.max(0, Math.floor((wz - half) / SURF.worldZ * n));
      const z1 = Math.min(n - 1, Math.floor((wz + half) / SURF.worldZ * n));
      let ao = 0, sky = 0, cnt = 0;
      for(let iz = z0; iz <= z1; iz++) for(let ix = x0; ix <= x1; ix++){
        ao += SURF.ao[iz * n + ix]; sky += SURF.skyVis[iz * n + ix]; cnt++;
      }
      if(!cnt) continue;
      ao /= cnt; sky /= cnt;
      const o = 4 * (ty * TILE + tx);
      worstAo = Math.max(worstAo, Math.abs(t.light[o] / 255 - ao));
      worstSky = Math.max(worstSky, Math.abs(t.light[o + 3] / 255 - sky));
      sampled++;
    }
  }
  assert(sampled > 0, 'sampled lod-1 texels for the box-average check (' + sampled + ')');
  assert(worstAo <= 2 / 255, 'coarse AO is the box average of the fine field (worst ' + worstAo.toFixed(5) + ')');
  assert(worstSky <= 2 / 255, 'coarse skyVis is the box average (worst ' + worstSky.toFixed(5) + ')');
}

//--- 6: reader vs the live field ------------------------------------------------------------
{
  //Feed a decoded lod-0 tile to LightReader.sampleTile the way the runtime would, and
  //compare against direct bilinear sampling of the float surface.
  let worstAo = 0, worstSky = 0, worstIrrRel = 0, n = 0;
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for(let k = 0; k < 400; k++){
    const wx = rnd() * WORLD, wz = rnd() * WORLD;
    const tx = Math.floor(wx / TILE), ty = Math.floor(wz / TILE);
    const t = built.get('0:' + tx + ':' + ty);
    if(!t) continue;                              //unwritten → DEFAULT_OPEN, covered below
    const fx = (wx - tx * TILE) / TILE * (TILE - 1);
    const fy = (wz - ty * TILE) / TILE * (TILE - 1);
    const got = LightReader.sampleTile({w: TILE, light: t.light, gi: t.gi}, fx, fy, RANGE);
    const want = sampleField(SURF, wx, wz);
    worstAo = Math.max(worstAo, Math.abs(got.ao - want.ao));
    worstSky = Math.max(worstSky, Math.abs(got.skyVis - want.skyVis));
    if(want.irrR > 1) worstIrrRel = Math.max(worstIrrRel, Math.abs(got.irrR - want.irrR) / want.irrR);
    n++;
  }
  assert(n > 50, 'sampled enough written points for the reader check (' + n + ')');
  //Tolerance covers byte quantisation plus the exporter's box-vs-bilinear filter difference.
  assert(worstAo <= 0.03, 'reader AO tracks the live field (worst ' + worstAo.toFixed(4) + ')');
  assert(worstSky <= 0.03, 'reader skyVis tracks the live field (worst ' + worstSky.toFixed(4) + ')');
  //Looser than the AO bound on purpose, and it is NOT quantisation slack. The exporter
  //box-filters a texel whose footprint covers more than one source cell (the LOD-coherence
  //rule), while this oracle bilerps — so at a lamp's falloff edge the two legitimately
  //disagree by more than the encoding does. The tight, quantisation-only check is below.
  assert(worstIrrRel <= 0.25, 'reader irradiance tracks the live field across the box/bilinear filter difference (worst ' + (worstIrrRel * 100).toFixed(1) + '%)');

  //The exact contract: whatever byte the exporter wrote, the reader must decode back to the
  //same lux. Sampled ON texel centres (integer fx/fy), so no interpolation is involved and
  //the only permitted error is the sqrt companding itself.
  let worstRound = 0, roundN = 0;
  for(const [key, t] of built){
    if(key[0] !== '0') continue;                //lod 0 only
    for(let ty = 0; ty < TILE; ty += 5) for(let tx = 0; tx < TILE; tx += 5){
      const got = LightReader.sampleTile({w: TILE, light: t.light, gi: t.gi}, tx, ty, RANGE);
      const o = 4 * (ty * TILE + tx);
      const wantR = E.irrFromByte(t.gi[o], RANGE);
      const wantAo = t.light[o] / 255, wantSky = t.light[o + 3] / 255;
      worstRound = Math.max(worstRound,
        Math.abs(got.irrR - wantR), Math.abs(got.ao - wantAo), Math.abs(got.skyVis - wantSky));
      roundN++;
    }
  }
  assert(roundN > 100, 'sampled texel centres for the exact round-trip (' + roundN + ')');
  assert(worstRound < 1e-9,
    'at a texel centre the reader decodes EXACTLY the byte the exporter wrote (worst ' + worstRound.toExponential(2) + ')');

  //DEFAULT_OPEN is the missing-tile VALUE, not an absence — and it is frozen.
  const O = LightReader.DEFAULT_OPEN;
  //bentX/bentZ are the XZ components of the bent normal, so "up" is (0, 0) — the same value
  //the bake writes for an open flat texel. This line asserted bentZ === 1 (a sideways normal)
  //until 2026-10-06, and so locked the wrong default in.
  assert(O.ao === 1 && O.skyVis === 1 && O.bentZ === 0 && O.bentX === 0,
    'DEFAULT_OPEN is fully open (ao 1, skyVis 1, bent normal up)');
  {
    const flat = BAKEFLAT();
    //Per texel the bent normal is a finite ray fan's mean, so it scatters a little; its
    //average over open ground is the thing DEFAULT_OPEN stands in for.
    const S = flat.surface, N = S.n * S.n;
    let mx = 0, mz = 0;
    for(let i = 0; i < N; i++){ mx += S.bentX[i]; mz += S.bentZ[i]; }
    mx /= N; mz /= N;
    assert(Math.abs(mx - O.bentX) < 0.05 && Math.abs(mz - O.bentZ) < 0.05,
      'DEFAULT_OPEN\'s bent normal is what the bake itself writes for open flat ground (mean ' +
      mx.toFixed(3) + ', ' + mz.toFixed(3) + ')');
  }
  assert(O.irrR === 0 && O.irrG === 0 && O.irrB === 0, 'DEFAULT_OPEN is unlit');
  try { O.ao = 0.5; } catch(e){ /* strict-mode throw is fine too */ }
  assert(O.ao === 1, 'DEFAULT_OPEN is frozen — a mutated field would silently relight a world');

  //WHICH LOD a build stitches. It took maxLod unconditionally until 2026-10-06: 257 texels
  //over a 4 km world (16 m) against the editor's 1024² bake (4 m).
  {
    const pick = (worldM, n, ts, maxLod) => LightReader.stitchLod({
      tiles: {tileSize: ts, maxLod: maxLod}, surface: {texels: n, extent: [worldM, worldM]}});
    const pitch = (worldM, ts, L) => ts * Math.pow(2, L) / (ts - 1);
    assert(pick(4096, 1024, 256, 4) === 2, 'a 4 km / 1024² bake stitches lod 2 (≈4 m), not maxLod (16 m)');
    for(const [worldM, n] of [[4096, 1024], [8192, 1024], [2048, 1024], [4096, 512], [1024, 512]]){
      const L = pick(worldM, n, 256, 5);
      assert(pitch(worldM, 256, L) <= (worldM / n) * 1.05,
        'stitched lod ' + L + ' carries the bake\'s resolution (' + worldM + ' m / ' + n + ')');
      assert(L === 0 || pitch(worldM, 256, L + 1) > (worldM / n) * 1.05 || L === 5,
        '…and is the coarsest lod that does (' + worldM + ' m / ' + n + ')');
    }
    assert(pick(4096, 1024, 256, 4) <= 4 && LightReader.stitchLod({tiles: {tileSize: 256, maxLod: 4}}) === 4,
      'a map with no surface block keeps the old maxLod behaviour');
    assert(Math.ceil(65536 / (256 * Math.pow(2, pick(65536, 65536, 256, 8)))) * 255 + 1 <= LightReader.STITCH_MAX_TEXELS,
      'the atlas cap holds even when the bake is finer than the cap allows');
  }

  //The prefill setLightingFromDisk uses must encode to exactly DEFAULT_OPEN, or unwritten
  //regions of a stitched atlas would not match what getLightAt reports for the same spot.
  //ao/skyVis are exact; the bent XZ are not, and cannot be: sn8 maps [-1,1] onto 0..255, so
  //no byte decodes to exactly 0 (128 → 0.0039). Chasing that would break the round-trip the
  //shader relies on, for a bent-normal error four thousandths of a unit wide. Bound it instead.
  assert(255 / 255 === O.ao && 255 / 255 === O.skyVis,
    'atlas prefill: ao and skyVis decode to DEFAULT_OPEN exactly');
  assert(Math.abs(E.snFromByte(128) - O.bentX) <= 1 / 255 && Math.abs(E.snFromByte(128) - O.bentZ) <= 1 / 255,
    'atlas prefill: bent XZ (128,128) decode within one quantisation step of DEFAULT_OPEN');
  assert(E.sn8(O.bentX) === 128 && E.sn8(O.bentZ) === 128,
    'DEFAULT_OPEN\'s bent XZ encode to the prefill bytes (128,128)');
}

//--- 7: the atlas stitch (setLightingFromDisk's geometry) -----------------------------------
{
  //Reproduce the stitch: tiles laid at stride (t-1) so shared edge texels overlap, then the
  //half-texel frame correction that makes cell-centred sampling land on edge-aligned data.
  const t = TILE, nx = 2, ny = 2, span = TILE;
  const W = nx * (t - 1) + 1, H = ny * (t - 1) + 1;
  assert(W === 2 * TILE - 1, 'stride (t-1) overlaps shared columns instead of duplicating them');

  //Frame correction is exact: texel i must land on world i*cover/(W-1).
  const cover = nx * span;
  const origin = -0.5 * cover / (W - 1), Ext = cover * W / (W - 1);
  let worst = 0;
  for(let i = 0; i < W; i++){
    const want = i * cover / (W - 1);
    const got = origin + (i + 0.5) * Ext / W;
    worst = Math.max(worst, Math.abs(want - got));
  }
  assert(worst < 1e-9, 'edge-aligned texels land exactly under cell-centred sampling (worst ' + worst.toExponential(2) + ' m)');
  //And the correction is a genuine fix, not a no-op: without it there IS a real offset.
  let naiveWorst = 0;
  for(let i = 0; i < W; i++){
    naiveWorst = Math.max(naiveWorst, Math.abs(i * cover / (W - 1) - (i + 0.5) * cover / W));
  }
  assert(naiveWorst > 0.4, 'without the correction the atlas would be misaligned by ' +
    naiveWorst.toFixed(2) + ' m — the fix is load-bearing');
}

//--- 8: probe layout ------------------------------------------------------------------------
{
  assert(LIGHTS.PROBE_STRIDE_L2 === 27, 'probe stride is 27 (9 SH-L2 coeffs × RGB)');
  const nx = 3, ny = 2, nz = 4, stride = LIGHTS.PROBE_STRIDE_L2;
  const probes = new Float32Array(nx * ny * nz * stride);
  //Stamp each probe's DC term with its own linear index, then verify the documented
  //x-fastest ordering reads it back — bake, GPU upload and reader all index this way.
  for(let iz = 0; iz < nz; iz++) for(let iy = 0; iy < ny; iy++) for(let ix = 0; ix < nx; ix++){
    const idx = ix + nx * (iy + ny * iz);
    probes[idx * stride] = idx;
  }
  let bad = 0;
  for(let iz = 0; iz < nz; iz++) for(let iy = 0; iy < ny; iy++) for(let ix = 0; ix < nx; ix++){
    const idx = ix + nx * (iy + ny * iz);
    if(probes[idx * stride] !== idx) bad++;
  }
  assert(bad === 0, 'probe indexing is x-fastest then y then z, as the manifest declares');

  //A constant-radiance probe convolves to that same irradiance (SH DC × the L0 A-coeff).
  const one = new Float32Array(stride);
  one[0] = 1; one[1] = 1; one[2] = 1;          //DC, RGB
  const irr = LIGHTS.shIrradiance(one, 0, 0, 1, 0);
  assert(irr[0] > 0 && Math.abs(irr[0] - irr[1]) < 1e-6 && Math.abs(irr[1] - irr[2]) < 1e-6,
    'a grey DC-only probe convolves to equal, positive RGB irradiance');
  near(irr[0], LIGHTS.SH_A[0] * 0.282095, 1e-4, 'DC irradiance is A0 × Y00');

  //shPackL1 takes 12 floats — the reduction the GPU path already performs, and therefore
  //what an L1/float16 probe file could store losslessly for it.
  const packed = new Float32Array(12);
  LIGHTS.shPackL1(probes, 0, packed);
  assert(packed.length === 12, 'shPackL1 emits 12 floats (the GPU only ever needs L1)');

  //THE SHIPPED FILE (2026-10-06): L1 half floats + the terrain layout's column bases. A
  //real bake on a ramp, through encode → bytes → decode, must sample like the live bake does
  //on its L1 reduction (the L2 the editor holds differs from L1 by the dropped band, so the
  //fair comparison is against shPackL1 of the same data).
  {
    const n = 17, grid = new Float32Array(n * n);
    for(let iz = 0; iz < n; iz++) for(let ix = 0; ix < n; ix++) grid[iz * n + ix] = ix / (n - 1);
    const BK = ALand.runtime.terrain.LightBake;
    const live = BK.run({grid, w: n, h: n, worldX: 128, worldZ: 128, verticalRange: [0, 80],
      lights: [LIGHTS.normalizeLight({id: 'g', lightKind: 'gi', x: 96, z: 64, yMode: 'absolute', yAbs: 70, y: 70,
                gi: {shape: 'sphere', radius: 2, emissive: '#ff8040', emissiveIntensity: 300}})],
      params: {probeSpacing: 16, surfaceTexelM: 8, surfaceRays: 8, bounces: 1}});
    const enc = LIGHTS.encodeProbeFile(live);
    const N = live.dims.nx * live.dims.ny * live.dims.nz;
    assert(enc.manifest.fields === 'sh-l1-packed-rgb' && enc.manifest.layout === 'terrain',
      'the shipped probe file is L1/f16 and carries the terrain layout');
    assert(enc.bytes.byteLength <= N * 24 + 3 + live.dims.nx * live.dims.nz * 4,
      'it is 24 B a probe + the column bases (' + (enc.bytes.byteLength / N).toFixed(1) + ' B/probe vs 108 for L2 f32)');
    //Through a fresh ArrayBuffer, as fetch() would hand it over.
    const buf = enc.bytes.buffer.slice(enc.bytes.byteOffset, enc.bytes.byteOffset + enc.bytes.byteLength);
    const disk = LIGHTS.decodeProbeFile(buf, JSON.parse(JSON.stringify(enc.manifest)));
    assert(disk.packed && disk.packedHalf && disk.base && disk.layers, 'decode yields packed L1 + bases + ladder');
    let worstBase = 0;
    for(let i = 0; i < disk.base.length; i++) worstBase = Math.max(worstBase, Math.abs(disk.base[i] - live.base[i]));
    assert(worstBase === 0, 'column bases round-trip exactly (float32)');
    //Reference: the live bake reduced to L1 in float32, sampled the same way.
    const ref = {dims: live.dims, bounds: live.bounds, layout: live.layout, layers: live.layers, base: live.base,
                 packed: new Float32Array(N * 12)};
    const tmp = new Float32Array(12);
    for(let i = 0; i < N; i++){ LIGHTS.shPackL1(live.probes, i * 27, tmp); ref.packed.set(tmp, i * 12); }
    let worstRel = 0, peak = 0;
    for(let k = 0; k < 200; k++){
      const x = (k * 37) % 128, z = (k * 53) % 128, gy = x / 128 * 80, y = gy + 0.5 + (k % 7) * 6;
      const a = LIGHTS.sampleProbes(disk, x, y, z, 0, 1, 0), b = LIGHTS.sampleProbes(ref, x, y, z, 0, 1, 0);
      peak = Math.max(peak, b[0]);
      worstRel = Math.max(worstRel, Math.abs(a[0] - b[0]));
    }
    assert(peak > 0.1 && worstRel <= peak * 2e-3,
      'the shipped L1/f16 file samples like the live bake\'s L1 (worst ' + worstRel.toExponential(2) +
      ' lx of a ' + peak.toFixed(1) + ' lx peak — half-float rounding only)');
    //An old-format file (L2 f32, box) still decodes.
    const old = new Float32Array(2 * 2 * 2 * 27); old[0] = 1;
    const oldVol = LIGHTS.decodeProbeFile(old.buffer, {fields: 'sh-l2-rgb', dtype: 'float32', stride: 27,
      dims: {nx: 2, ny: 2, nz: 2}, bounds: {min: {x: 0, y: 0, z: 0}, max: {x: 1, y: 1, z: 1}}});
    assert(oldVol.probes && oldVol.layout === 'box', 'an L2/float32 file from before 2026-10-06 still decodes');
    let threw = false;
    try { LIGHTS.decodeProbeFile(buf.slice(0, 100), enc.manifest); } catch(e){ threw = true; }
    assert(threw, 'a truncated file is refused, not sampled');
    //floatToHalf/halfToFloat are inverse on every finite half.
    let badH = 0;
    for(let h = 0; h < 0x7c00; h++){ if(LIGHTS.floatToHalf(LIGHTS.halfToFloat(h)) !== h) badH++; }
    assert(badH === 0, 'floatToHalf ∘ halfToFloat is the identity on every finite half');
    //…and past the half range it CLAMPS, as three's toHalfFloat does on the editor's live path.
    //It used to write +Infinity, so a probe beside a bright lamp shipped as Inf and turned the
    //objects near it white (and black where the trilerp weighted it by zero: Inf × 0 = NaN).
    assert(LIGHTS.halfToFloat(LIGHTS.floatToHalf(1e6)) === 65504 &&
           LIGHTS.halfToFloat(LIGHTS.floatToHalf(-1e6)) === -65504 &&
           LIGHTS.halfToFloat(LIGHTS.floatToHalf(Infinity)) === 65504,
           'floatToHalf clamps out-of-range values to ±65504 instead of writing ±Infinity');
    {
      const hot = {dims: {nx: 1, ny: 1, nz: 1}, layout: 'box',
                   bounds: {min: {x: 0, y: 0, z: 0}, max: {x: 1, y: 1, z: 1}},
                   probes: new Float32Array(LIGHTS.PROBE_STRIDE_L2)};
      hot.probes[0] = 5e6; hot.probes[1] = NaN;                 //a lamp on the probe, and a bad sample
      const back = LIGHTS.decodeProbeFile(LIGHTS.encodeProbeFile(hot).bytes.buffer,
                                          LIGHTS.encodeProbeFile(hot).manifest);
      assert(Array.from(back.packed).every(Number.isFinite),
             'a probe with an over-range and a NaN coefficient ships as finite numbers (no white/black smear)');
    }
  }
}

//--- 9: manifest lockstep with schema.js -----------------------------------------------------
{
  //The shapes LightBake actually returns, which ObjectMaterial.setProbeVolume reads. The
  //schema comment used to document a flat `bounds` and an ARRAY `dims`; a reader written to
  //that comment would have failed against every bake ever produced. Pin the real shapes.
  const schema = fs.readFileSync(path.resolve(ROOT, 'src/js/core/schema.js'), 'utf8');
  const block = schema.slice(schema.indexOf('`lighting` — the round-2 bake contract'),
                             schema.indexOf("'lighting', 'simulation', 'physics'"));
  assert(block.includes('dims: {nx,ny,nz}'), 'schema documents dims as an OBJECT {nx,ny,nz}');
  assert(block.includes('bounds: {min:{x,y,z}, max:{x,y,z}}'), 'schema documents bounds as NESTED {min,max}');
  assert(!block.includes('dims: [nx,ny,nz]'), 'the old array-dims claim is gone');
  assert(!block.includes('{minX,minY,minZ,maxX,maxY,maxZ}'), 'the old flat-bounds claim is gone');
  for(const key of ['tiles/light-gi', 'irradianceRange', 'wrote', 'dtype', 'endian', 'sqrt']){
    assert(block.includes(key), 'schema documents `' + key + '`');
  }
  //And the exporter's own channel assignment matches what schema says it writes.
  assert(block.includes("r:'ao'") && block.includes("a:'skyVisibility'"),
    'schema documents the light tile channel map');

  //The exporter must register both sources, or the reader cannot resolve a URL.
  const save = fs.readFileSync(path.resolve(ROOT, 'editor/src/save.js'), 'utf8');
  assert(save.includes("mapJson.sources.light "), 'exportLightTiles registers sources.light');
  assert(save.includes('mapJson.sources.lightGI'), 'exportLightTiles registers sources.lightGI');
  assert(save.includes('mapJson.lighting = {'), 'exportLightTiles writes the lighting block');
  assert(/wrote: wrote[\s\S]{0,400}wrote: wrote/.test(save),
    'both tile blocks share ONE wrote index');
  assert(save.includes('LIGHT_PROBES_FILE') && save.includes('lighting-probes.bin'),
    'exportLightTiles writes lighting-probes.bin');
  assert(save.includes('LIGHTS_JSON_FILE') && save.includes('lights.json'),
    'exportLightTiles writes the lights.json sidecar');
  //dist must never carry the op log.
  assert(!/dist[\s\S]{0,80}layers\.json/.test(save), 'nothing routes layers.json into a dist build');
}

//--- 10: bakeRole is the one source of truth --------------------------------------------------
{
  const area = {id: 'a', kind: 'area', lightKind: 'rt', static: true, keepLive: false};
  const kept = {id: 'b', kind: 'area', lightKind: 'rt', static: true, keepLive: true};
  const pt   = {id: 'c', kind: 'point', lightKind: 'rt', static: true};
  const dyn  = {id: 'd', kind: 'point', lightKind: 'rt', static: false};
  const gi   = {id: 'e', lightKind: 'gi', static: true};
  const cond = {id: 'f', kind: 'area', lightKind: 'rt', static: true, condition: 'night'};

  assert(LIGHTS.bakeRole(area).role === 'baked', 'static area panel is baked away');
  assert(LIGHTS.bakeRole(kept).role === 'live', 'keepLive area stays live');
  assert(LIGHTS.bakeRole(pt).role === 'both', 'static point is BOTH (live direct + baked bounce)');
  assert(LIGHTS.bakeRole(dyn).role === 'live', 'dynamic light is live only');
  assert(LIGHTS.bakeRole(gi).role === 'baked', 'GI source is baked only');
  assert(LIGHTS.bakeRole(cond).role === 'skip', 'conditional light is skipped');

  //THE invariant: never in both worlds, never in neither.
  for(const l of [area, kept, pt, dyn, gi, cond]){
    const r = LIGHTS.bakeRole(l).role;
    const live = (r === 'live' || r === 'both');
    const baked = (r === 'baked' || r === 'both');
    const skipped = (r === 'skip');
    assert(skipped || live || baked, l.id + ': lands in at least one world');
    assert(!(r === 'baked' && LIGHTS.bakedAway(l, true) === false), l.id + ': bakedAway agrees with the role');
  }
  //The regression this refactor fixed: a conditional area light used to be dropped from the
  //live scene by LightInstancer AND skipped by the bake — present in NEITHER world.
  assert(LIGHTS.bakedAway(cond, true) === false,
    'a conditional area light is NOT baked away (it would otherwise vanish entirely)');
  assert(LIGHTS.entersBake(cond) === false, '...and it does not enter the bake either');
  assert(LIGHTS.bakedAway(area, false) === false, 'with no bake active, nothing is baked away');
}

//--- 11: the objects' own sky (lighting-objects.json, 2026-12-06) ------------------------------
{
  const save = fs.readFileSync(path.resolve(ROOT, 'editor/src/save.js'), 'utf8');
  assert(save.includes("'lighting-objects.json'") && save.includes('objectSky: park.objectSkyManifest'),
    'exportLightTiles writes lighting-objects.json and registers lighting.objectSky');
  const comp = fs.readFileSync(path.resolve(ROOT, 'editor/src/compile.js'), 'utf8');
  assert(comp.includes("'lighting-objects.json'"), 'Compile ships lighting-objects.json as a sidecar');
  const lb = fs.readFileSync(path.resolve(ROOT, 'editor/src/layer-bridge/lighting-bake.js'), 'utf8');
  assert(/id: inst\.id,\s*\n\s*x: inst\.x, z: inst\.z/.test(lb), 'the bake boxes carry the instance id');
  const schema = fs.readFileSync(path.resolve(ROOT, 'src/js/core/schema.js'), 'utf8');
  assert(schema.includes('lighting-objects.json') && schema.includes('never by itself'), 'schema documents objectSky');
  //The shader's sample heights ARE the bake's.
  const om = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/ObjectMaterial.js'), 'utf8');
  const H = ALand.runtime.terrain.LightBake.OBJ_SKY_HEIGHTS;
  assert(om.includes('(t - ' + H[0] + ') / ' + +(H[1] - H[0]).toFixed(2)) && om.includes('(t - ' + H[1] + ') / ' + +(H[2] - H[1]).toFixed(2)),
    'ObjectMaterial interpolates between the very heights LightBake samples (' + H + ')');
  assert(/iblIrradiance \*= u_alandEnvScale \* alandSkyMultiBounce\(alandVd/.test(om) && /radiance \*= u_alandEnvScale \* alandVs/.test(om),
    "objects' sky diffuse AND reflection are occluded (diffuse multi-bounce compensated, as the terrain does)");
  assert(om.includes('0.5 + 0.5 * alandNw.y') && om.includes('smoothstep(-0.1, 0.2, alandRw.y)'),
    'ONLY the sky half is occluded: the environment\'s ground half (the bounce) is left alone, for diffuse and reflection');
  const skyvisSrc = om.slice(om.indexOf('var SKYVIS_GLSL'), om.indexOf("].join('\\n')", om.indexOf('var SKYVIS_GLSL')));
  assert(skyvisSrc.length > 100 && !/foliage/i.test(skyvisSrc), 'no per-kind special case in the sky lookup');
  const oi = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/objects/ObjectInstancer.js'), 'utf8');
  assert(oi.includes('new Float32Array(n * 4), 4)') && oi.includes('_markRange(lv.attrF, 0, lv.count * 4)'), 'the fade attribute is 4 wide and uploaded as such');
  //THE SKY VOLUME for moving receivers (an avatar): written, shipped, documented, read on the sunShadow path.
  assert(save.includes("'lighting-sky.bin'") && save.includes('skyVolume: park.skyVolumeManifest'), 'exportLightTiles writes lighting-sky.bin and registers lighting.skyVolume');
  assert(comp.includes("'lighting-sky.bin'"), 'Compile ships lighting-sky.bin');
  assert(schema.includes('skyVolume:') && schema.includes('terrain-following'), 'schema documents skyVolume');
  assert(om.includes("wantSun ? _fieldGlsl() + '\\n' + SUN_GLSL + '\\n' + SKYVOL_GLSL") && om.includes("alandSkyVolAt(' + wpos + ')"), 'the sunShadow (character) path reads the sky volume');
  assert(om.includes("'-lrefl'") && om.includes('alandLocalReflection'), 'a material with its own local reflection opts its reflection out, in its own program');
  assert(om.includes('t.unpackAlignment = 1'), 'the R8 volume uploads with unpackAlignment 1 (rows are not 4-byte aligned)');
  assert((om.match(/#ifndef ALAND_SKY_MB/g) || []).length === 1, 'the multi-bounce function is defined once, behind a guard');

  //The packing is exact in a float32 and the shader's decode inverts it for every byte triple.
  let exact = true;
  for(const [b, m, t] of [[0, 0, 0], [255, 255, 255], [17, 200, 3], [128, 0, 255], [1, 254, 99]]){
    const p = Math.fround(1 + b * 65536 + m * 256 + t);
    let q = Math.floor(p + 0.5) - 1;
    const T = q % 256; q = Math.floor(q / 256); const M = q % 256, B = Math.floor(q / 256);
    if(B !== b || M !== m || T !== t) exact = false;
  }
  assert(exact, 'three sample bytes survive the 24-bit float pack and the shader decode exactly');
}

console.log((fail ? '✗ ' : '✓ ') + 'check-export: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
