//check-macro-paint.js — guards the macro-scale painting fixes (2026-10-06).
//
//Painting with big brushes from far out tore the terrain, got slower every stroke until the
//tab died, and made every camera move sit in "Rebuilding terrain history". Root causes: a
//per-texel Map journal that every compositor path deep-copied, and neighbourhood tools
//(smooth/flatten) that journalled `new − current` against whatever lod happened to be loaded.
//
//Checks:
//  1. RESIDENCY INDEPENDENCE — a 256 m smooth + flatten + raise drag, replayed with every
//     LOD-0 tile resident and with none, records the SAME journal (0.0 m). On the old code the
//     two differed by metres; that difference was the tear.
//  2. From afar == up close — paint with no LOD-0 resident, then stream every LOD-0 tile in:
//     each tile equals the same stroke painted with full residency, and the shared border
//     texels agree between owners (no step at a tile edge).
//  3. An arriving tile in a layer whose ops are all residency-independent is DERIVED — no
//     repair, no replay.
//  4. Fifty macro strokes on a folding layer: per-stroke fold time stays flat, and the
//     journal + checkpoints don't multiply memory (snapshots share, copy-on-write).
//  5. A small brush (snapLod 0) with full residency is byte-identical to HEAD's BrushEngine
//     at LOD 0 — the promise that close-up painting is unchanged.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/raise.js',
  'src/js/runtime/tools/smooth.js',
  'src/js/runtime/tools/flatten.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/streaming/TileCache.js',
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/tools/BrushTip.js',
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerReplay.js',
  'src/js/runtime/layers/LayerReplayJob.js',
  'src/js/runtime/layers/TerrainCompositor.js'
];

function loadALand(overrides){
  const ALand = {};
  for(const f of FILES){
    const src = (overrides && overrides[f]) || fs.readFileSync(path.resolve(ROOT, f), 'utf8');
    new Function('ALand', src)(ALand);
  }
  const L = ALand.runtime.layers;
  if(!L.normalizeBlend) L.normalizeBlend = b => b || 'add';
  if(!L.normalizeMask)  L.normalizeMask  = m => m || null;
  if(!L.maskActive)     L.maskActive     = () => false;
  return ALand;
}

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

//8×8 LOD-0 tiles of 128 texels: a 1024 m world, lods 0..3. Coarse lods 2..3 are the
//"pinned" pyramid (heightPinLod = 2), always resident, like the editor.
const tileSize = 128, TILES = 8, maxLod = 3, PIN = 2, WORLD = TILES * tileSize, VS = 100;
const pristine = (wx, wz) => 0.3 + 0.12 * Math.sin(wz * 0.021) * Math.cos(wx * 0.013) + 0.03 * Math.sin(wx * 0.31 + wz * 0.17);

function makeWorld(AL, opts){
  opts = opts || {};
  const tm = AL.core.tileMath;
  const TD = AL.runtime.director && AL.runtime.director.TerrainDirector;
  const map = new Map();
  const cache = { map, get(id){ const e = map.get(id); return e ? e.tile : null; }, has(id){ return map.has(id); } };
  const director = {
    _ready: true,
    heightSource: { tileSize, maxLod },
    heightCache: cache,
    mapJson: { bounds: { size: [WORLD, WORLD], verticalRange: [0, VS], heightEncoding: [0, VS] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(),
    _heightJournal: new Map(),
    _compBase: {},
    heightPinLod: PIN,
    _onTilePreEdit(id, lod, tile){
      if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice();
    },
    addHeightJournalDelta(id, x, y, texel, w, h, delta){
      if(AL.core.heightJournal) AL.core.heightJournal.add(director._heightJournal, id, x, y, texel, w, h, delta);
    }
  };
  function buildTile(lod, tx, ty){
    const lws = tileSize * (1 << lod), wpp = lws / (tileSize - 1);
    const data = new Float32Array(tileSize * tileSize);
    for(let py = 0; py < tileSize; py++) for(let px = 0; px < tileSize; px++){
      data[py * tileSize + px] = pristine(tx * lws + px * wpp, ty * lws + py * wpp);
    }
    return { data, width: tileSize, height: tileSize, x: tx, y: ty, lod, texture: {} };
  }
  function add(lod, tx, ty){ map.set(tm.tileId(lod, tx, ty), { tile: buildTile(lod, tx, ty), lastUsed: 0 }); }
  for(let lod = (opts.lod0 ? 0 : 1); lod <= maxLod; lod++){
    const n = TILES >> lod;
    for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++) add(lod, tx, ty);
  }
  const engine = new AL.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;
  director.paintStroke = o => engine.applyStroke(o);
  return { AL, director, map, tm, buildTile, add };
}

//A from-afar drag: 256 m radius, frozen snapLod from the editor's rule (radius-derived here,
//since lod 2 is resident in both worlds).
function macroOps(L, AL, W, salt){
  const s = salt || 0;
  const eng = W.director.getBrushEngine();
  const mk = (toolId, r, dabs, extra) => L.Operation({ layerId: 'L1', kind: 'stroke', toolId,
    params: extra || {},
    payload: Object.assign({ radius: r, strength: 0.6, invert: false, dabs,
                             snapLod: eng.chooseSnapLod(r, dabs[0].worldX, dabs[0].worldZ) }) });
  const line = (x0, z0, x1, z1, n) => Array.from({ length: n }, (_, i) => ({
    worldX: x0 + (x1 - x0) * i / (n - 1), worldZ: z0 + (z1 - z0) * i / (n - 1), rotation: 0 }));
  return [
    { op: mk('raise', 256, line(200 + s, 300, 800 - s, 650, 12)) },
    { op: mk('smooth', 256, line(300, 200 + s, 700, 800 - s, 10), { passes: 4 }) },
    { op: mk('flatten', 200, line(620 - s, 260, 400, 700 + s, 8), { mode: 'mean' }) }
  ];
}

function replayInto(AL, W, ops){
  const ctx = { field: () => new AL.runtime.tools.HeightField(W.director), resolveTip: () => null,
                resolveBake: () => null, resolveNoise: () => null };
  AL.runtime.layers.LayerReplay.replay(W.director, ops, ctx);
}

const AL = loadALand();
const L = AL.runtime.layers, HJ = AL.core.heightJournal, tm = AL.core.tileMath;

//--- 1 + 2: residency independence -------------------------------------------------
{
  const Wfull = makeWorld(AL, { lod0: true }), Wfar = makeWorld(AL, { lod0: false });
  //Painted FROM AFAR (snapLod frozen against the far world), then replayed at both residencies.
  const ops = macroOps(L, AL, Wfar);
  check(ops[1].op.payload.snapLod >= PIN, 'a 256 m brush freezes a pinned snapshot lod', 'snapLod ' + ops[1].op.payload.snapLod);
  //…and up close (LOD 0 under the whole footprint) ANY size keeps full detail (snapLod 0):
  //a big Smooth has to see LOD-0 speckle to remove it.
  const closeLod = Wfull.director.getBrushEngine().chooseSnapLod(256, 500, 500);
  check(closeLod === 0, 'the same 256 m brush up close keeps full detail', 'snapLod ' + closeLod);
  replayInto(AL, Wfull, ops);
  replayInto(AL, Wfar, ops);
  const jd = HJ.maxDiff(Wfull.director._heightJournal, Wfar.director._heightJournal) * VS;
  //(Additive deltas are clamp(cur + a) − cur: float-identical to a only up to rounding,
  //~1e-16, and `cur` differs between the two worlds. Neighbourhood tools: exact.)
  check(jd < 1e-9, 'full-residency vs no-LOD-0 replay journal identical', jd.toExponential(2) + ' m');
  check(HJ.count(Wfull.director._heightJournal) > 50000, 'the strokes really journalled a macro area',
        HJ.count(Wfull.director._heightJournal) + ' texels');

  //Stream every LOD-0 tile into the from-afar world; compare to the up-close world.
  let worst = 0, at = null;
  for(let ty = 0; ty < TILES; ty++) for(let tx = 0; tx < TILES; tx++){
    Wfar.add(0, tx, ty);
    const t = Wfar.map.get(tm.tileId(0, tx, ty)).tile;
    Wfar.director.heightSource && AL.runtime.director;  //(no director class loaded; apply inline)
    const picks = HJ.picks(Wfar.director._heightJournal, 0, tx, ty, tileSize);
    picks.forEach((d, i) => { const nv = t.data[i] + d; t.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv); });
    const u = Wfull.map.get(tm.tileId(0, tx, ty)).tile;
    for(let i = 0; i < t.data.length; i++){
      const d = Math.abs(t.data[i] - u.data[i]);
      if(d > worst){ worst = d; at = tx + ',' + ty; }
    }
  }
  check(worst * VS < 1e-4, 'a from-afar stroke streamed in == the same op replayed with LOD 0 resident (every texel)',
        (worst * VS).toExponential(2) + ' m' + (at ? ' @' + at : ''));
  //Shared border texels between horizontal neighbours.
  let gap = 0;
  for(let ty = 0; ty < TILES; ty++) for(let tx = 0; tx < TILES - 1; tx++){
    const a = Wfar.map.get(tm.tileId(0, tx, ty)).tile, b = Wfar.map.get(tm.tileId(0, tx + 1, ty)).tile;
    for(let py = 0; py < tileSize; py++){
      const d = Math.abs(a.data[py * tileSize + tileSize - 1] - b.data[py * tileSize]);
      if(d > gap) gap = d;
    }
  }
  check(gap * VS < 1e-4, 'shared tile borders agree after streaming in (no step at an edge)', (gap * VS).toExponential(2) + ' m');
}

//--- 3: an arrival in a residency-independent layer is derived, not replayed ----------
{
  const W = makeWorld(AL, { lod0: false });
  //Two LOD-0 tiles resident at replay time; the rest arrive later.
  W.add(0, 3, 3); W.add(0, 4, 3);
  const ops = macroOps(L, AL, W);
  const plan = [{ layerId: 'L1', blend: 'add', opacity: 0.5, mask: null, ops }];
  const ctx = { field: () => new AL.runtime.tools.HeightField(W.director), resolveTip: () => null,
                resolveBake: () => null, resolveNoise: () => null };
  L.TerrainCompositor.recompute(W.director, plan, ctx);
  //Arrivals: stream-in compose like the editor's hook (pristine + composite journal).
  for(const [tx, ty] of [[2, 3], [5, 4], [4, 4]]){
    W.add(0, tx, ty);
    const t = W.map.get(tm.tileId(0, tx, ty)).tile;
    W.director._onTilePreEdit(tm.tileId(0, tx, ty), 0, t);
    HJ.picks(W.director._heightJournal, 0, tx, ty, tileSize).forEach((d, i) => {
      const nv = t.data[i] + d; t.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
    });
  }
  const entry = W.director._layerCache.L1;
  const t45 = W.map.get(tm.tileId(0, 4, 4)).tile;
  check(L.TerrainCompositor.entryStaleForTile(entry, t45, tileSize), 'the arrival is stale for the cached entry');
  check(!L.TerrainCompositor.arrivalNeedsReplay(W.director, plan[0], entry, t45, tileSize),
        'arrivalNeedsReplay: no (every op is residency-independent)');
  W.director._texProfile = true;
  const logs = [];
  const origInfo = console.info; console.info = (m) => logs.push(String(m));
  L.TerrainCompositor.recompute(W.director, plan, ctx);
  console.info = origInfo;
  const line = logs.join(' | ');
  check(/derived:3/.test(line) && !/FULL|repair:/.test(line), 'all three arrivals DERIVED — no repair, no replay', line);
  //The fold reports which tiles it changed — the editor re-authors their (height/slope-masked)
  //textures from that list, so a texture pass that ran before the fold can't leave stale masks
  //(island-sholes' missing stone layer on load).
  const ch = W.director._foldChangedTiles || [];
  const arrived = [[2, 3], [5, 4], [4, 4]].map(([x, y]) => tm.tileId(0, x, y));
  check(arrived.every(id => ch.indexOf(id) >= 0) && ch.length < W.map.size,
        'the fold reports exactly the tiles it changed (for texture re-authoring)', `${ch.length} of ${W.map.size} resident tiles`);
  //…and the derived rows equal a cold full replay over the same residency.
  const Wc = makeWorld(AL, { lod0: false });
  for(const [tx, ty] of [[3, 3], [4, 3], [2, 3], [5, 4], [4, 4]]) Wc.add(0, tx, ty);
  const ctxc = { field: () => new AL.runtime.tools.HeightField(Wc.director), resolveTip: () => null,
                 resolveBake: () => null, resolveNoise: () => null };
  L.TerrainCompositor.recompute(Wc.director, plan, ctxc);
  let worst = 0;
  for(const [tx, ty] of [[2, 3], [5, 4], [4, 4]]){
    const a = W.map.get(tm.tileId(0, tx, ty)).tile.data, b = Wc.map.get(tm.tileId(0, tx, ty)).tile.data;
    for(let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  }
  check(worst * VS < 1e-4, 'derived rows fold to the same terrain as a cold replay', (worst * VS).toExponential(2) + ' m');
}

//--- 4: fifty macro strokes on a folding layer: flat cost, shared memory ------------
{
  const W = makeWorld(AL, { lod0: false });
  const ctx = { field: () => new AL.runtime.tools.HeightField(W.director), resolveTip: () => null,
                resolveBake: () => null, resolveNoise: () => null };
  const ops = [];
  const times = [];
  for(let k = 0; k < 50; k++){
    const more = macroOps(L, AL, W, (k * 37) % 200);
    ops.push(more[k % 3]);
    const plan = [{ layerId: 'L1', blend: 'add', opacity: 0.5, mask: null, ops: ops.slice() }];
    const t0 = process.hrtime.bigint();
    L.TerrainCompositor.recompute(W.director, plan, ctx);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const early = avg(times.slice(2, 10)), late = avg(times.slice(40, 50));
  check(late < early * 2.5 + 20, 'per-stroke fold time stays flat over 50 macro strokes',
        `strokes 3-10 ${early.toFixed(1)} ms, 41-50 ${late.toFixed(1)} ms`);
  //Checkpoints hold the same journal ENTRIES as the cache entry, not copies.
  //Each macro stroke rewrites about a third of this small world, so count distinct buffers
  //against entries: a deep copy per checkpoint would make them equal.
  const ring = (W.director._layerCkpt && W.director._layerCkpt.L1) || [];
  const bufs = new Set(); let total = 0;
  for(const ck of ring.concat([W.director._layerCache.L1])){
    if(ck.journal) ck.journal.forEach((e) => { total++; bufs.add(e.data); });
  }
  check(total > 0 && bufs.size < total * 0.8, 'checkpoints share journal tiles instead of deep-copying them (copy-on-write)',
        `${bufs.size} buffers behind ${total} entries`);
}

//--- 5: small brush, full residency == HEAD at LOD 0 ---------------------------------
{
  let oldBE = null, oldTM = null;
  try {
    oldBE = execSync('git show HEAD:src/js/runtime/tools/BrushEngine.js', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    oldTM = execSync('git show HEAD:src/js/core/tile-math.js', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch(_){}
  if(!oldBE || /heightJournal/.test(oldTM)){
    console.log('      (skipped: HEAD already carries the dense journal — nothing older to compare against)');
  } else {
    const OLD = loadALand({ 'src/js/runtime/tools/BrushEngine.js': oldBE, 'src/js/core/tile-math.js': oldTM });
    const dabs = [[300, 310], [318, 322], [337, 330], [355, 345]];
    for(const radius of [24, 100]){
      const Wn = makeWorld(AL, { lod0: true }), Wo = makeWorld(OLD, { lod0: true });
      Wo.director.addHeightJournalDelta = function(){};
      const snapLod = Wn.director.getBrushEngine().chooseSnapLod(radius, dabs[0][0], dabs[0][1]);
      for(const tool of ['smooth', 'flatten', 'raise']){
        for(const [x, z] of dabs){
          const o = { worldX: x, worldZ: z, radius, strength: 0.6, params: tool === 'smooth' ? { passes: 3 } : {} };
          Wn.director.paintStroke(Object.assign({}, o, { snapLod, tool: AL.runtime.tools.registry.get(tool), field: new AL.runtime.tools.HeightField(Wn.director) }));
          Wo.director.paintStroke(Object.assign({}, o, { tool: OLD.runtime.tools.registry.get(tool), field: new OLD.runtime.tools.HeightField(Wo.director) }));
        }
      }
      let worst = 0;
      for(let ty = 0; ty < TILES; ty++) for(let tx = 0; tx < TILES; tx++){
        const a = Wn.map.get(tm.tileId(0, tx, ty)).tile.data, b = Wo.map.get(tm.tileId(0, tx, ty)).tile.data;
        for(let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
      }
      check(snapLod === 0 && worst === 0, `r=${radius} up close (snapLod ${snapLod}) is byte-identical to HEAD at LOD 0`,
            (worst * VS).toExponential(2) + ' m');
    }
  }
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
