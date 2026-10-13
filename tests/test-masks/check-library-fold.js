//check-library-fold — saved masks: the library's op log, and a linked mask gating both folds.
//
//§1 MaskLibrary: append/undo/redo, delete-by-action, duplicate mints FRESH action numbers,
//   serialize → load round-trips and floors the id counter + the global action counter.
//§2 Terrain fold: a layer with maskRef is gated per texel by ctx.maskTile — 0 leaves the
//   ground below untouched, 1 is the unmasked result, amount 0.5 halves an add delta.
//§3 Texture fold (CPU reference): a linked mask on a FILL layer paints exactly the mask; on a
//   painted layer it multiplies the coverage; the base layer is never gated.
//
//Run: node tests/test-masks/check-library-fold.js

const H = require('./common.js');
const ALand = H.loadALand(['src/js/runtime/layers/LayerReplay.js', 'src/js/runtime/layers/TerrainCompositor.js']);
const L = ALand.runtime.layers, T = ALand.runtime.tools;
const ML = L.MaskLibrary;
const tm = ALand.core.tileMath;

//--- §1 library ------------------------------------------------------------------------------
{
  const lib = new ML();
  let changes = [];
  lib.onChanged = (id, why) => changes.push(why);
  const m = lib.create({ name: 'Cliffs' });
  H.ok(m.id === 'mask-1' && m.base === 0, '§1 create: mask-1, black base');
  const a = lib.appendOp(m.id, { kind: 'mgen', payload: { genUid: 'u1', gen: { type: 'fill', params: {} }, combine: 'set' } });
  const b = lib.appendOp(m.id, { kind: 'stroke', toolId: 'brush', payload: { dabs: [] } });
  H.ok(a.layerId === 'mask:mask-1' && b.action > a.action, '§1 ops are tagged mask:<id> with rising actions');
  lib.undo(m.id);
  H.ok(m.opLog.ops.length === 1 && m.redo.length === 1, '§1 undo moves the newest op to redo');
  lib.redo(m.id);
  H.ok(m.opLog.ops.length === 2 && m.redo.length === 0, '§1 redo restores it');
  const d = lib.duplicate(m.id);
  H.ok(d.opLog.ops.length === 2 && d.opLog.ops[0].action !== a.action && d.opLog.ops[0].layerId === 'mask:' + d.id,
       '§1 duplicate copies the log with fresh actions under its own id');
  H.ok(lib.ownerOfAction(b.action) === m.id, '§1 ownerOfAction finds the mask');
  const del = lib.deleteOp(b.action);
  H.ok(del && del.maskId === m.id && m.opLog.ops.length === 1, '§1 deleteOp by action');
  H.ok(changes.indexOf('delete') >= 0 && changes.indexOf('append') >= 0, '§1 onChanged reports content edits');

  const doc = JSON.parse(JSON.stringify(lib.serialize()));
  const lib2 = new ML().load(doc);
  H.ok(lib2.list().length === 2 && lib2.get(m.id).opLog.ops[0].action === a.action, '§1 round-trip keeps ops + actions');
  const m3 = lib2.create({});
  H.ok(m3.id === 'mask-3', '§1 load floors the id counter (got ' + m3.id + ')');
  H.ok(L.peekActionNumber() >= lib2.maxAction(), '§1 load floors the global action counter');
  H.ok(L.normalizeMaskRef({ id: 'x', amount: 2 }).amount === 1 && L.normalizeMaskRef(null) === null, '§1 normalizeMaskRef clamps / nulls');
}

//--- §2 terrain fold -------------------------------------------------------------------------
const TS = 32;
function terrainWorld(){
  const map = new Map();
  const director = {
    _ready: true,
    heightSource: { tileSize: TS, maxLod: 1 },
    heightCache: { map, get(id){ const e = map.get(id); return e ? e.tile : null; } },
    mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(), _heightJournal: new Map(), _compBase: {},
    _onTilePreEdit(id, lod, tile){ if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice(); },
    addHeightJournalDelta(lod0TileId, x, y, texel, w, h, delta){ ALand.core.heightJournal.add(this._heightJournal, lod0TileId, x, y, texel, w, h, delta); }
  };
  function add(lod, tx, ty){
    map.set(tm.tileId(lod, tx, ty), { tile: { data: new Float32Array(TS * TS).fill(0.2), width: TS, height: TS, x: tx, y: ty, lod, texture: {} }, lastUsed: 0 });
  }
  for(let y = 0; y < 2; y++) for(let x = 0; x < 2; x++) add(0, x, y);
  add(1, 0, 0);
  const engine = new T.BrushEngine(director);
  director.getBrushEngine = () => engine;
  director.paintStroke = o => engine.applyStroke(o);
  return director;
}
const raise = L.Operation({ layerId: 'L1', kind: 'stroke', toolId: 'raise',
  payload: { radius: 24, strength: 1, invert: false, dabs: [{ worldX: 32, worldZ: 32 }, { worldX: 30, worldZ: 34 }] } });
function fold(maskRef, maskTile){
  const dir = terrainWorld();
  const ctx = { field: () => new T.HeightField(dir), resolveTip: () => null, resolveBake: () => null, maskTile };
  L.TerrainCompositor.recompute(dir, [{ layerId: 'L1', blend: 'add', opacity: 1, mask: null, maskRef, ops: [{ op: raise }] }], ctx);
  return dir;
}
//Left half of the world (x < 32) masked out, right half open — sampled at each tile's texels.
function halfMask(ref, tile){
  const ext = TS * Math.pow(2, tile.lod), out = new Float32Array(tile.width * tile.height);
  for(let j = 0; j < tile.height; j++) for(let i = 0; i < tile.width; i++){
    const wx = tile.x * ext + i / (tile.width - 1) * ext;
    const v = wx < 32 ? 0 : 1;
    out[j * tile.width + i] = 1 - ref.amount * (1 - (ref.invert ? 1 - v : v));
  }
  return out;
}
{
  const open = fold(null, null);
  const ref = { id: 'm', invert: false, amount: 1, enabled: true };
  const gated = fold(ref, halfMask);
  const half = fold({ id: 'm', invert: false, amount: 0.5, enabled: true }, (r, t) => { const o = new Float32Array(t.width * t.height); o.fill(0.5); return o; });
  const left = tm.tileId(0, 0, 0), right = tm.tileId(0, 1, 0);
  const oL = open.heightCache.get(left).data, gL = gated.heightCache.get(left).data;
  const oR = open.heightCache.get(right).data, gR = gated.heightCache.get(right).data, hR = half.heightCache.get(right).data;
  let raised = 0, leftKept = true, rightSame = true, halfOk = true;
  for(let i = 0; i < oL.length; i++){
    if(oL[i] > 0.2 + 1e-6) raised++;
    if(Math.abs(gL[i] - 0.2) > 1e-7 && (i % TS) < TS - 1) leftKept = false;   //the border texel sits at x = 32
    if(Math.abs(gR[i] - oR[i]) > 1e-7 && (i % TS) > 0) rightSame = false;
    if(Math.abs((hR[i] - 0.2) - (oR[i] - 0.2) * 0.5) > 1e-6) halfOk = false;
  }
  H.ok(raised > 50, '§2 the stroke raises the open fold (' + raised + ' texels)');
  H.ok(leftKept, '§2 maskRef 0 leaves the ground below untouched');
  H.ok(rightSame, '§2 maskRef 1 is the unmasked result');
  H.ok(halfOk, '§2 a 0.5 gate halves an add delta');
}

//--- §3 texture fold (CPU) -------------------------------------------------------------------
{
  const TCH = require('../test-texture-coverage/common.js');
  const C = ALand.runtime.streaming.TileCache;
  const TC = L.TextureCompositor, N = 8;
  function dirFor(){
    const d = {
      _ready: true, heightSource: { tileSize: N, maxLod: 0 },
      mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
      worldAuthority: { invalidateTile(){} },
      splatCache: new C(8), splat2Cache: new C(8), splatIdxCache: new C(8), splatIdx2Cache: new C(8), heightCache: new C(8),
      splatSource: {}, splat2Source: {}, splatIdxSource: {}, splatIdx2Source: {},
      materialLibrary: { ready: true, materials: [{ name: 'sand' }, { name: 'rock' }], getIndex(n){ const i = ['sand', 'rock'].indexOf(n); return i < 0 ? undefined : i; } },
      refreshSplatBindings(){}
    };
    const engine = new T.BrushEngine(d);
    d.getBrushEngine = () => engine; d.paintStroke = o => engine.applyStroke(o);
    const id = tm.tileId(0, 0, 0);
    d.splatCache.set(id, { width: N, height: N, x: 0, y: 0, lod: 0, data: null, texture: null });
    d.heightCache.set(id, { width: N, height: N, x: 0, y: 0, lod: 0, data: new Float32Array(N * N), texture: null });
    return { d, id };
  }
  //Columns 0..3 mask 1, 4..7 mask 0.
  const colMask = (ref, t) => { const o = new Float32Array(t.width * t.height); for(let i = 0; i < o.length; i++) o[i] = (i % t.width) < 4 ? 1 : 0; return o; };
  const ctx = Object.assign(TCH.makeCtx({}, {}), { maskTile: colMask });
  const { d, id } = dirFor();
  const ref = { id: 'm', invert: false, amount: 1, enabled: true };
  TC.recompute(d, [
    { layerId: 'base', materialId: 'sand', isBase: true, opacity: 1, ops: [], maskRef: ref },
    { layerId: 'rock', materialId: 'rock', fill: true, opacity: 1, ops: [], mask: { type: 'none' }, maskRef: ref }
  ], ctx, null);
  const w = d.splatCache.get(id).data, ix = d.splatIdxCache.get(id).data;
  let left = true, right = true;
  for(let i = 0; i < N * N; i++){
    const top = ix[i * 4];
    if((i % N) < 4){ if(!(top === 1 && w[i * 4] === 255)) left = false; }
    else if(!(top === 0 && w[i * 4] === 255)) right = false;
  }
  H.ok(left, '§3 fill layer + linked mask: rock exactly where the mask is 1');
  H.ok(right, '§3 …and the (ungated) base shows where it is 0');
}

H.done('check-library-fold');
