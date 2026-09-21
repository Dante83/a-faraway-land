//check-scoped-repair.js — guards the Tier-2 scoped REPAIR replay (2026-07-27).
//
//Tier 1 made an arriving tile INVALIDATE every cached layer result that did not replay
//over it, which is correct but costs a full replay of the whole op log across every
//resident tile (~7.7 s on mountainpeak, once per movement burst). Tier 2 instead REPAIRS
//the entry: it replays the layer over a small scratch world around the arrived tiles and
//merges the produced rows + journal deltas back in.
//
//That is only legitimate because a brush op's reach is BOUNDED, and bounded by the SAME
//rectangle it writes: BrushEngine._buildSnapshot reads exactly [worldX ± radius] and
//smooth.prepare bakes its blur grid over that same dab bbox. TerrainCompositor._repairRegion
//sweeps the op list unioning the footprints that overlap, forward to find what the arrival
//could have tainted (the harvest region H) and backward to find what has to be present for
//H to come out exact (the scratch region S).
//
//NOTE ON WHAT FAILS WITHOUT THE FIX: a full replay is also byte-correct, so the value
//assertions below pass either way. The assertion that actually pins Tier 2 down is "the
//arrival was REPAIRED, not replayed" (check 1 of each scenario, read off the compositor's
//own profile line). The byte checks are what stop the fast path from ever being wrong.
//
//Checks, per scenario:
//  1. The arrival is served by the repair path — no FULL replay in the fold's profile,
//     and the B._debug self-check agrees to 0.00 m.
//  2. Every repaired row is byte-identical to a cold full-residency replay's row. This
//     covers the COARSE rows too, which is where it first went wrong: a lod-4 tile spans
//     the whole world, so its row can only be spliced inside H, never swapped wholesale.
//  3. The repaired journal equals the cold replay's, i.e. the inflated residency-fallback
//     deltas that caused the z=2048 tear are evicted rather than merged.
//  4. Widening the region, and disabling the op prefilter, both change nothing.
//  5. After the fold, stream-in reconstruction == live tiles, and shared borders agree.
//Plus two bail scenarios (a world-spanning smooth chain, a parametric transform) which must
//fall back to a full replay and still converge, and a scoping check that the repair really
//does stay a small slice of a big world.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/raise.js',
  'src/js/runtime/tools/smooth.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/tools/BrushTip.js',
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerReplay.js',
  'src/js/runtime/layers/LayerReplayJob.js',
  'src/js/runtime/layers/TerrainCompositor.js'
];

function loadALand(){
  const ALand = {};
  for(const f of FILES) new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand);
  const L = ALand.runtime.layers;
  if(!L.normalizeBlend) L.normalizeBlend = b => b || 'add';
  if(!L.normalizeMask)  L.normalizeMask  = m => m || null;
  if(!L.maskActive)     L.maskActive     = () => false;
  return ALand;
}

const AL = loadALand();
const L = AL.runtime.layers;
const TC = L.TerrainCompositor;
const tm = AL.core.tileMath;

//World shape is mutable so the last scenario can widen it: the scoping win only shows up
//once the world is bigger than one repair region (which is the mountainpeak case).
const tileSize = 256, VS = 100;
let TILES = 4, maxLod = 2;                               //4x4 LOD-0 tiles = a 1024 m world

//Pristine base: sloped + rolling, so smooth has real work everywhere.
function baseAt(wx, wz){
  return 0.30 + 0.22 * Math.sin(wz * 0.017) * Math.cos(wx * 0.011) + 0.06 * Math.sin(wx * 0.004);
}
function tileData(lod, tx, ty){
  const data = new Float32Array(tileSize * tileSize);
  const lws = tileSize * Math.pow(2, lod), wpp = lws / (tileSize - 1);
  for(let py = 0; py < tileSize; py++){
    for(let px = 0; px < tileSize; px++){
      data[py * tileSize + px] = baseAt(tx * lws + px * wpp, ty * lws + py * wpp);
    }
  }
  return data;
}

function makeWorld(skip){
  const map = new Map();
  const cache = { map, get(id){ const e = map.get(id); return e ? e.tile : null; } };
  const director = {
    _ready: true,
    heightSource: { tileSize, maxLod },
    heightCache: cache,
    mapJson: { bounds: { verticalRange: [0, VS] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(),
    _heightJournal: new Map(),
    _compBase: {},
    _onTilePreEdit(id, lod, tile){
      if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice();
    }
  };
  director.addHeightJournalDelta = function(id, x, y, texel, w, h, delta){
    if(!delta) return;
    let e = this._heightJournal.get(id);
    if(!e){ e = { x, y, w, h, vals: new Map() }; this._heightJournal.set(id, e); }
    const s = (e.vals.get(texel) || 0) + delta;
    if(s > -1e-7 && s < 1e-7){
      e.vals.delete(texel);
      if(e.vals.size === 0) this._heightJournal.delete(id);
    } else e.vals.set(texel, s);
  };
  const add = (lod, tx, ty) => {
    if(skip && skip.has(`${lod}:${tx}:${ty}`)) return;
    map.set(tm.tileId(lod, tx, ty),
      { tile: { data: tileData(lod, tx, ty), width: tileSize, height: tileSize, x: tx, y: ty, lod, texture: {} }, lastUsed: 0 });
  };
  for(let lod = 0; lod <= maxLod; lod++){
    const n = TILES >> lod;
    for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++) add(lod, tx, ty);
  }
  const engine = new AL.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;
  director.paintStroke = o => engine.applyStroke(o);
  return { director, map };
}

//Grid assets a scenario wants resolvable (bake/smooth deltas), keyed by bakeId, plus the
//"visible" subset in fold order. Bake deltas deliberately never enter the height journal
//(LayerReplay._applyBakeDelta bypasses it) — the editor's stream-in hook re-applies them
//from their assets right after the journal, so any reconstruction here must do the same or
//it is just measuring the bake's own amplitude.
const BAKES = {};
let VISIBLE_BAKES = [];
const ctxFor = (W) => ({
  field: () => new AL.runtime.tools.HeightField(W.director),
  resolveTip: () => null,
  resolveBake: (id) => (id && BAKES[id]) || null,
  resolveNoise: () => null
});

const stroke = (toolId, radius, dabs) => ({ op: L.Operation({
  layerId: 'L1', kind: 'stroke', toolId, payload: { radius, strength: 0.5, invert: false, dabs } }) });

//The editor's stream-in composition, verbatim in order: pristine bytes → composite journal
//→ every visible grid delta. Used both for an arriving tile and for the reconstruction the
//coherence check compares the fold against.
function composeStreamIn(W, tile, id, gmap){
  tm.boxFilterDeltasToTile(gmap, tile.lod, tile.x, tile.y, tile.width).forEach((delta, i) => {
    const nv = tile.data[i] + delta;
    tile.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
  });
  const stub = { heightSource: { tileSize, maxLod } };
  for(const asset of VISIBLE_BAKES) L.LayerReplay.applyBakeAssetToTile(stub, tile, id, asset, 1);
}
function journalMap(W){
  const gmap = new Map();
  W.director._heightJournal.forEach((e) => {
    e.vals.forEach((delta, texel) => { tm.deltaMapSet(gmap, e.x, e.y, texel, e.w, delta); });
  });
  return gmap;
}
//Stream a pristine tile in the way the editor's height hook does, snapshotting the pristine
//bytes as base on the way past.
function streamIn(W, lod, tx, ty){
  const id = tm.tileId(lod, tx, ty);
  const tile = { data: tileData(lod, tx, ty), width: tileSize, height: tileSize, x: tx, y: ty, lod, texture: {} };
  W.map.set(id, { tile, lastUsed: 0 });
  W.director._onTilePreEdit(id, lod, tile);
  composeStreamIn(W, tile, id, journalMap(W));
}

//Run a recompute with the compositor's own profiling on, capturing its summary line so we
//can tell a repair from a full replay without reaching into privates.
function recomputeProfiled(W, plan){
  const d = W.director;
  d._texProfile = true;
  const seen = [];
  const real = console.info;
  console.info = (...a) => { seen.push(a.join(' ')); };
  try { TC.recompute(d, plan, ctxFor(W)); } finally { console.info = real; d._texProfile = false; }
  return seen.join('\n');
}

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

//Worst |difference| in metres between two id→Float32Array row maps, over `ids`.
const nameOf = (id) => { const c = tm.tileIdCoords(Number(id)); return `lod${c.lod} (${c.x},${c.y})`; };
function rowDiff(a, b, ids){
  let worst = 0, at = null;
  for(const id of ids){
    const ra = a[id], rb = b[id];
    if(!ra !== !rb){ return { worst: Infinity, at: `${nameOf(id)} (present in only one)` }; }
    if(!ra || !rb || ra.length !== rb.length) continue;
    for(let i = 0; i < ra.length; i++){
      const d = Math.abs(ra[i] - rb[i]);
      if(d > worst){ worst = d; at = nameOf(id); }
    }
  }
  return { worst: worst * VS, at };
}

function journalDiff(ja, jb){
  let worst = 0, at = null;
  const ids = new Set([...ja.keys(), ...jb.keys()]);
  for(const id of ids){
    const ea = ja.get(id), eb = jb.get(id);
    const texels = new Set([...(ea ? ea.vals.keys() : []), ...(eb ? eb.vals.keys() : [])]);
    for(const t of texels){
      const d = Math.abs(((ea && ea.vals.get(t)) || 0) - ((eb && eb.vals.get(t)) || 0));
      if(d > worst){ worst = d; at = id; }
    }
  }
  return { worst: worst * VS, at };
}

//--- one scenario: replay partial, stream the tile in, repair, compare to cold ----------
//`missing` is one [x,y] or a list of them. A real movement burst lands a SCATTER of tiles
//along the whole leading edge, not one — and treating their bounding box as a single repair
//region made it span most of the world and bail, which is the stall that survived the first
//cut of Tier 2. Multi-tile scenarios are what keep that fixed.
function scenario(name, ops, missing, expectRepair, opts){
  const missingList = Array.isArray(missing[0]) ? missing : [missing];
  console.log(`\n--- ${name} ---`);
  const plan = [{ layerId: 'L1', blend: 'add', opacity: 1, mask: null, ops }];
  const keys = missingList.map(([x, y]) => `0:${x}:${y}`);
  const missingIds = missingList.map(([x, y]) => tm.tileId(0, x, y));

  //Cold reference: everything resident from the start.
  const Wc = makeWorld(null);
  TC.recompute(Wc.director, plan, ctxFor(Wc));
  const cold = Wc.director._layerCache['L1'];

  //Partial: replay without the tile, then it arrives.
  const Wp = makeWorld(new Set(keys));
  TC.recompute(Wp.director, plan, ctxFor(Wp));
  const stale = Wp.director._layerCache['L1'];
  check(!!stale && missingIds.every(id => !stale.loadedAtReplay[id]),
        `the partial replay really did miss ${missingIds.length > 1 ? missingIds.length + ' tiles' : 'the tile'}`);
  const preJ = journalDiff(stale.journal, cold.journal);
  console.log(`      (pre-repair journal divergence: ${preJ.worst.toFixed(3)} m — the tear's raw material)`);

  for(const [x, y] of missingList) streamIn(Wp, 0, x, y);
  Wp.director._verifyRepair = true;      //the B._debug self-check, exercised here too
  const log = recomputeProfiled(Wp, plan);
  Wp.director._verifyRepair = false;

  //1. served by the repair path, not a replay
  const repaired = /repair:/.test(log), fullReplay = /FULL/.test(log);
  if(expectRepair){
    check(repaired && !fullReplay, 'the arrival was REPAIRED, not full-replayed', log.trim().split('\n').pop());
    //The B._debug self-check must agree, and must actually have run.
    const vm = /repair verify: rows Δ([\d.]+) m.*journal Δ([\d.]+) m/.exec(log);
    check(!!vm && +vm[1] === 0 && +vm[2] === 0,
          'the _verifyRepair self-check ran and reported no divergence',
          vm ? `rows ${vm[1]} m, journal ${vm[2]} m` : 'no verify line logged');
    //The point of Tier 2: the scratch world must be a SMALL slice of the resident set.
    //Without this, a margin regression would still be byte-correct and silently useless.
    if(opts && opts.maxScratchTiles != null){
      const sm = /repair:[^,\]]*?(\d+)scratch/.exec(log);
      check(!!sm && +sm[1] <= opts.maxScratchTiles,
            `the repair stayed scoped (≤ ${opts.maxScratchTiles} of ${Wp.map.size} resident tiles)`,
            sm ? `${sm[1]} tiles` : 'no repair line logged');
    }
  } else {
    check(!repaired && fullReplay, 'unrepairable layer correctly fell back to a full replay', log.trim().split('\n').pop());
  }

  //2 + 3. byte-identity of rows and journal against the cold replay
  const fixed = Wp.director._layerCache['L1'];
  const ids = new Set([...Object.keys(cold.tiles), ...Object.keys(fixed.tiles)]);
  const rd = rowDiff(fixed.tiles, cold.tiles, ids);
  check(rd.worst === 0, 'every repaired row is byte-identical to the cold full replay',
        `worst ${rd.worst.toFixed(4)} m${rd.at ? ' at ' + rd.at : ''}`);
  const jd = journalDiff(fixed.journal, cold.journal);
  check(jd.worst === 0, 'the repaired journal equals the cold replay (fallback deltas evicted)',
        `worst ${jd.worst.toFixed(4)} m${jd.at ? " at " + nameOf(jd.at) : ""}`);

  //4. Region + prefilter sensitivity. Widening the harvest/scratch regions must change
  //   nothing (the footprint-union sweep really does contain every kernel's reach), and
  //   neither must replaying the ops the prefilter dropped (they really are no-ops here).
  if(expectRepair){
    const variant = (label, apply) => {
      const Wd = makeWorld(new Set(keys));
      TC.recompute(Wd.director, plan, ctxFor(Wd));
      for(const [x, y] of missingList) streamIn(Wd, 0, x, y);
      const restore = apply();
      try { TC.recompute(Wd.director, plan, ctxFor(Wd)); } finally { restore(); }
      const alt = Wd.director._layerCache['L1'];
      const d = rowDiff(fixed.tiles, alt.tiles, new Set(Object.keys(alt.tiles)));
      check(d.worst === 0, label, `worst ${d.worst.toFixed(4)} m${d.at ? ' at ' + d.at : ''}`);
    };
    variant('doubling the repair region changes nothing', () => {
      TC.REPAIR_REGION_SCALE = 2;
      return () => { TC.REPAIR_REGION_SCALE = 1; };
    });
    variant('replaying the prefiltered-out ops changes nothing', () => {
      TC.REPAIR_OP_PREFILTER = false;
      return () => { TC.REPAIR_OP_PREFILTER = true; };
    });
  }

  //5. the fold's live tiles must still be reconstructable from base + composite journal,
  //   and shared borders must agree — the invariant the tear violated.
  let worst = 0, worstTile = null, seam = 0;
  const gmap = journalMap(Wp);
  Wp.map.forEach((e) => {
    const t = e.tile;
    const id = tm.tileId(t.lod, t.x, t.y);
    const base = Wp.director._compBase[id];
    if(!base) return;
    const recon = { data: base.slice(), width: t.width, height: t.height, x: t.x, y: t.y, lod: t.lod };
    composeStreamIn(Wp, recon, id, gmap);
    for(let i = 0; i < t.data.length; i++){
      const q = Math.abs(t.data[i] - recon.data[i]);
      if(q > worst){ worst = q; worstTile = `${t.lod}/${t.x}_${t.y}`; }
    }
  });
  {
    const [mx, mz] = missingList[0];
    const north = Wp.map.get(tm.tileId(0, mx, mz)).tile.data;
    const southE = Wp.map.get(tm.tileId(0, mx, mz + 1));
    if(southE){
      const south = southE.tile.data;
      for(let i = 0; i < tileSize; i++){
        const d = Math.abs(north[(tileSize - 1) * tileSize + i] - south[i]);
        if(d > seam) seam = d;
      }
    }
  }
  check(worst * VS < 0.01, 'stream-in reconstruction == fold live tiles everywhere',
        `worst ${(worst * VS).toFixed(4)} m at ${worstTile}`);
  check(seam * VS < 0.01, 'shared border row: owners agree', `gap ${(seam * VS).toFixed(4)} m`);
}

//--- scenario A: relief across the seam, then smooths straddling it ---------------------
{
  const ops = [];
  for(let s = 0; s < 3; s++){
    const dabs = [];
    for(let i = 0; i < 12; i++) dabs.push({ worldX: 180 + i * 30, worldZ: 470 + s * 20 + i * 5 });
    ops.push(stroke('raise', 46, dabs));
  }
  for(let s = 0; s < 2; s++){
    const dabs = [];
    for(let i = 0; i < 12; i++) dabs.push({ worldX: 190 + i * 32, worldZ: 505 + s * 8 });
    ops.push(stroke('smooth', 46, dabs));
  }
  scenario('A · relief + smooths straddling the (1,1)/(1,2) seam', ops, [1, 1], true);
}

//--- scenario B: CHAINED smooths marching in from outside the margin --------------------
//Five overlapping smooth strokes stepping toward the target tile. Each one's output feeds
//the next's read window, so this is what would break a margin that under-counts the chain.
{
  const ops = [];
  const dabs0 = [];
  for(let i = 0; i < 16; i++) dabs0.push({ worldX: 120 + i * 48, worldZ: 300 + i * 18 });
  ops.push(stroke('raise', 52, dabs0));
  for(let s = 0; s < 5; s++){
    const dabs = [];
    for(let i = 0; i < 10; i++) dabs.push({ worldX: 700 - s * 90 + i * 20, worldZ: 300 + s * 45 + i * 12 });
    ops.push(stroke('smooth', 40, dabs));
  }
  scenario('B · chained smooths marching toward (1,1)', ops, [1, 1], true);
}

//--- scenario C: bail — a smooth chain that daisy-chains across the whole map -----------
//Each smooth overlaps the next, so the dependency region really does grow from the arrived
//tile out to the far corner: there is no local answer, and repair must hand back to a full
//replay rather than produce a cheap wrong one. Correctness must be untouched.
{
  TILES = 8; maxLod = 3;
  const ops = [stroke('raise', 60, [{ worldX: 420, worldZ: 470 }, { worldX: 500, worldZ: 500 }])];
  for(let s = 0; s < 12; s++){
    const dabs = [];
    for(let i = 0; i < 6; i++) dabs.push({ worldX: 330 + s * 130 + i * 22, worldZ: 430 + s * 120 + i * 18 });
    ops.push(stroke('smooth', 130, dabs));
  }
  scenario('C · world-spanning smooth chain → bail to full replay', ops, [1, 1], false);
  TILES = 4; maxLod = 2;
}

//--- scenario D: bail — a parametric (unfrozen) selection transform ---------------------
//Its read region is the selection, not a dab bbox, so its reach cannot be bounded and
//_repairMargin refuses the layer outright.
{
  const ops = [
    stroke('raise', 46, [{ worldX: 420, worldZ: 470 }, { worldX: 480, worldZ: 500 }]),
    { op: L.Operation({ layerId: 'L1', kind: 'transform',
        payload: { field: 'height', dx: 12, dz: 0, mode: 'move' } }) }
  ];
  scenario('D · parametric transform → bail to full replay', ops, [1, 1], false);
}

//--- scenario E: the actual point — a BIG world, where scoping is a real saving ---------
//On the 4x4 worlds above the margin swallows the whole map, so those scenarios prove
//correctness but not economy. Widen to 8x8 (85 tiles across 4 lods, the mountainpeak
//shape in miniature) and a modest pair of smooths must touch only a corner of it.
{
  TILES = 8; maxLod = 3;
  const ops = [];
  for(let s = 0; s < 2; s++){
    const dabs = [];
    for(let i = 0; i < 10; i++) dabs.push({ worldX: 300 + i * 24, worldZ: 470 + s * 16 + i * 6 });
    ops.push(stroke('raise', 38, dabs));
  }
  for(let s = 0; s < 2; s++){
    const dabs = [];
    for(let i = 0; i < 10; i++) dabs.push({ worldX: 310 + i * 26, worldZ: 500 + s * 7 });
    ops.push(stroke('smooth', 38, dabs));
  }
  //margin = 2 smooths × 2 × 38 = 152 m, so S = the arrived tile ⊕ 304 m — a 3x3-ish
  //LOD-0 block plus its coarse ancestors, nowhere near the 85-tile resident set.
  scenario('E · 8x8 world: the repair stays local', ops, [1, 1], true, { maxScratchTiles: 30 });
  TILES = 4; maxLod = 2;
}

//--- scenario F: the mountainpeak shape — a GRID layer (bake + strokes) -----------------
//This is the layer that produced the tear: an erosion bake plus a couple of smooths. It is
//also where the cost actually lives, because a whole-world grid op re-samples EVERY
//resident tile (LayerReplay._applyBakeDelta walks the entire cache), so scoping the tile
//set is the saving — unlike a pure stroke layer, whose cost is dab-bound either way.
//A grid entry is ALSO the case _missingForEntry treats specially (every non-loaded tile
//counts, plus any loaded tile the entry has no row for), so it needs its own coverage.
{
  TILES = 8; maxLod = 3;
  const world = TILES * tileSize, n = 129;
  const delta = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    delta[y * n + x] = 0.05 * Math.sin(x * 0.21) * Math.cos(y * 0.17) - 0.02 * Math.sin(y * 0.09);
  }
  BAKES['bake-F'] = { delta, w: n, h: n, worldX: world, worldZ: world };
  VISIBLE_BAKES = [BAKES['bake-F']];
  const ops = [
    { op: L.Operation({ layerId: 'L1', kind: 'bake', payload: { bakeId: 'bake-F' } }) }
  ];
  for(let s = 0; s < 2; s++){
    const dabs = [];
    for(let i = 0; i < 10; i++) dabs.push({ worldX: 300 + i * 26, worldZ: 495 + s * 9 + i * 4 });
    ops.push(stroke('smooth', 38, dabs));
  }
  scenario('F · grid bake + smooths (the mountainpeak layer shape)', ops, [1, 1], true, { maxScratchTiles: 30 });
  delete BAKES['bake-F'];
  VISIBLE_BAKES = [];
  TILES = 4; maxLod = 2;
}

//--- scenario G: a SCATTERED movement burst — what actually shipped broken ---------------
//Dante's report after the first cut: "jumping to the center still has a long recalculating
//bit... anyplace else, too". A burst does not land one tile, it lands a diagonal scatter
//along the leading edge, and the bounding box of a diagonal is mostly empty — so a single
//repair region over all of them wanted 195 of 341 tiles and bailed straight back to the full
//replay. Fixed by clustering with a span cap, plus a no-replay path for arrivals that only
//lack the whole-world grid deltas. This scenario is the guard.
{
  TILES = 8; maxLod = 3;
  const world = TILES * tileSize, n = 129;
  const delta = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    delta[y * n + x] = 0.05 * Math.sin(x * 0.19) * Math.cos(y * 0.13);
  }
  BAKES['bake-G'] = { delta, w: n, h: n, worldX: world, worldZ: world };
  VISIBLE_BAKES = [BAKES['bake-G']];
  const ops = [
    { op: L.Operation({ layerId: 'L1', kind: 'bake', payload: { bakeId: 'bake-G' } }) }
  ];
  for(let s = 0; s < 2; s++){
    const dabs = [];
    for(let i = 0; i < 10; i++) dabs.push({ worldX: 300 + i * 26, worldZ: 495 + s * 9 + i * 4 });
    ops.push(stroke('smooth', 38, dabs));
  }
  //Ten tiles stepping diagonally across the map: two by the brushwork, the rest far from it
  //and therefore grid-only (no replay at all).
  const burst = [[1,1],[2,1],[3,2],[4,3],[5,3],[1,4],[0,5],[6,4],[5,6],[2,6]];
  scenario('G · scattered movement burst across the map', ops, burst, true, { maxScratchTiles: 45 });
  delete BAKES['bake-G'];
  VISIBLE_BAKES = [];
  TILES = 4; maxLod = 2;
}

//--- the ASYNC path: a repair must go through the worker, not the main thread ------------
//The first cut ran the scoped replay in process. That removed the progress overlay (no worker
//job) but froze the tab instead — Firefox's slow-script dialog — which is a worse trade than
//the thing it replaced. recomputeAsync now runs repairs through ctx.replayAsync FIRST, so the
//fold behind them is pure cache hits. These checks pin that down: a repair is dispatched, it
//ships a SCOPED spec rather than the whole resident set, no full replay follows it, and the
//result is byte-identical to repairing synchronously.
(async function(){
  console.log('\n--- H · repairs run through the worker, scoped ---');
  TILES = 8; maxLod = 3;
  const world = TILES * tileSize, n = 129;
  const delta = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    delta[y * n + x] = 0.05 * Math.sin(x * 0.19) * Math.cos(y * 0.13);
  }
  BAKES['bake-H'] = { delta, w: n, h: n, worldX: world, worldZ: world };
  VISIBLE_BAKES = [BAKES['bake-H']];
  const ops = [{ op: L.Operation({ layerId: 'L1', kind: 'bake', payload: { bakeId: 'bake-H' } }) }];
  for(let s = 0; s < 2; s++){
    const dabs = [];
    for(let i = 0; i < 10; i++) dabs.push({ worldX: 300 + i * 26, worldZ: 495 + s * 9 + i * 4 });
    ops.push(stroke('smooth', 38, dabs));
  }
  const plan = [{ layerId: 'L1', blend: 'add', opacity: 1, mask: null, ops }];
  const burst = [[1,1],[2,1],[3,2],[4,3],[5,3],[1,4]];
  const keys = burst.map(([x, y]) => `0:${x}:${y}`);

  const build = () => {
    const W = makeWorld(new Set(keys));
    TC.recompute(W.director, plan, ctxFor(W));
    for(const [x, y] of burst) streamIn(W, 0, x, y);
    return W;
  };

  //Reference: the same arrival repaired synchronously.
  const Wsync = build();
  TC.recompute(Wsync.director, plan, ctxFor(Wsync));
  const syncEntry = Wsync.director._layerCache['L1'];

  //Async: dispatch through a replayAsync that honours job.spec, exactly as the editor's
  //_replayAsync now does.
  const Wa = build();
  const jobs = [];
  const ctxA = ctxFor(Wa);
  ctxA.replayAsync = (job) => {
    jobs.push(job);
    if(!job.spec) throw new Error('a repair must ship a scoped spec, not a whole-world job');
    return Promise.resolve(L.LayerReplayJob.run(job.spec));
  };
  const usedWorker = await TC.recomputeAsync(Wa.director, plan, ctxA, { getPlan: () => plan });

  check(jobs.length === 1, 'the repair was dispatched off-thread exactly once', `${jobs.length} job(s)`);
  check(jobs.length === 1 && !!jobs[0].spec, 'it shipped a scoped spec, not a full replay');
  const shipped = jobs.length && jobs[0].spec ? jobs[0].spec.tiles.length : -1;
  check(shipped > 0 && shipped < Wa.map.size / 2,
        `the shipped spec stayed scoped (${shipped} of ${Wa.map.size} resident tiles)`);
  check(usedWorker !== true, 'and no full worker replay followed it', `usedWorker=${usedWorker}`);

  const asyncEntry = Wa.director._layerCache['L1'];
  const ids = new Set([...Object.keys(syncEntry.tiles), ...Object.keys(asyncEntry.tiles)]);
  const rd = rowDiff(asyncEntry.tiles, syncEntry.tiles, ids);
  check(rd.worst === 0, 'async-repaired rows byte-equal sync-repaired rows',
        `worst ${rd.worst.toFixed(4)} m${rd.at ? ' at ' + rd.at : ''}`);
  const jd = journalDiff(asyncEntry.journal, syncEntry.journal);
  check(jd.worst === 0, 'async-repaired journal byte-equals the sync one',
        `worst ${jd.worst.toFixed(4)} m`);

  delete BAKES['bake-H'];
  VISIBLE_BAKES = [];
  TILES = 4; maxLod = 2;

  console.log('');
  console.log(failures ? `${failures} check(s) FAILED` : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
