//check-groups — folders: nested structure edits, the fold program, and true compositing.
//
//§1 LayerStack: delete / duplicate / move take a folder's WHOLE subtree (they used to take
//   direct children only, orphaning a sub-folder's layers).
//§2 L.foldProgram nests begin/layer/end by gpath.
//§3 Terrain: an isolated folder of two REPLACE layers blended at 50% lands half-way between
//   the ground and the TOP layer (a pass-through folder would give a different answer); a
//   pass-through-only plan is byte-identical to the flat fold; a folder's linked mask gates.
//§4 Texture (CPU reference fold): isolated vs pass-through by hand, and a program with no
//   folders is byte-identical to the plain fold.
//
//Run: node tests/test-masks/check-groups.js

const H = require('./common.js');
const ALand = H.loadALand(['src/js/runtime/layers/LayerReplay.js', 'src/js/runtime/layers/TerrainCompositor.js']);
const L = ALand.runtime.layers, T = ALand.runtime.tools;
const tm = ALand.core.tileMath;

//--- §1 structure ------------------------------------------------------------------------------
{
  const S = new L.LayerStack([
    L.Layer({ id: 'root', kind: 'group', root: true, chunk: 'terrain' }),
    L.Layer({ id: 'G1', kind: 'group', parentId: 'root' }),
    L.Layer({ id: 'G2', kind: 'group', parentId: 'G1' }),
    L.Layer({ id: 'a', kind: 'terrain', parentId: 'G2' }),
    L.Layer({ id: 'b', kind: 'terrain', parentId: 'G1' }),
    L.Layer({ id: 'c', kind: 'terrain', parentId: 'root' })
  ]);
  H.ok(S.descendants('G1').map(l => l.id).join() === 'G2,a,b', '§1 descendants walk the whole subtree');
  const dup = S.duplicate('G1');
  const ids = S.layers.map(l => l.id);
  H.ok(S.layers.length === 10, '§1 duplicate copies all four nodes (got ' + S.layers.length + ')');
  const copyG2 = S.layers[ids.indexOf(dup.id) + 1];
  H.ok(copyG2.kind === 'group' && copyG2.parentId === dup.id && S.layers[ids.indexOf(dup.id) + 2].parentId === copyG2.id,
       '§1 the copy keeps nesting (grandchild → copied sub-folder)');
  S.moveBefore('c', dup.id);
  H.ok(S.layers[1].id === 'c', '§1 moveBefore a sibling folder');
  S.move('G1', -1);
  const gi = S.indexOf('G1');
  H.ok(S.layers.slice(gi, gi + 4).map(l => l.id).join() === 'G1,G2,a,b', '§1 move carries the whole subtree');
  const removed = S.remove('G1');
  H.ok(removed.length === 4 && !S.find('a') && !S.find('G2'), '§1 delete removes grandchildren too');
  H.ok(!L.groupIsolates({ kind: 'group', compose: 'pass' }) &&
       !L.groupIsolates({ kind: 'group', compose: 'pass', maskRef: { id: 'm', amount: 0 } }) &&
       L.groupIsolates({ kind: 'group', compose: 'pass', maskRef: { id: 'm', amount: 1 } }) &&
       L.groupIsolates({ kind: 'group', compose: 'isolate' }), '§1 a linked mask (or compose:isolate) isolates a folder');
}

//--- §2 program --------------------------------------------------------------------------------
{
  const P = L.foldProgram([{ gpath: [] }, { gpath: ['A'] }, { gpath: ['A', 'B'] }, { gpath: ['A'] }, { gpath: ['C'] }, { gpath: [] }]);
  const s = P.map(p => p.op === 'layer' ? p.k : (p.op === 'begin' ? '[' + p.gid : p.gid + ']')).join(' ');
  H.ok(s === '0 [A 1 [B 2 B] 3 A] [C 4 C] 5', '§2 program nests (got "' + s + '")');
  H.ok(!L.hasGroups(L.foldProgram([{}, {}])), '§2 no folders → plain layers');
}

//--- §3 terrain ----------------------------------------------------------------------------------
const TS = 32;
function terrainWorld(){
  const map = new Map();
  const director = {
    _ready: true, heightSource: { tileSize: TS, maxLod: 0 },
    heightCache: { map, get(id){ const e = map.get(id); return e ? e.tile : null; } },
    mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(), _heightJournal: new Map(), _compBase: {},
    _onTilePreEdit(id, lod, tile){ if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice(); },
    addHeightJournalDelta(lod0TileId, x, y, texel, w, h, delta){ ALand.core.heightJournal.add(this._heightJournal, lod0TileId, x, y, texel, w, h, delta); }
  };
  map.set(tm.tileId(0, 0, 0), { tile: { data: new Float32Array(TS * TS).fill(0.2), width: TS, height: TS, x: 0, y: 0, lod: 0, texture: {} }, lastUsed: 0 });
  const engine = new T.BrushEngine(director);
  director.getBrushEngine = () => engine; director.paintStroke = o => engine.applyStroke(o);
  return director;
}
//Flatten strokes to absolute heights: lower layer → 0.6, upper → 0.4 (hard brush, full cover in the middle).
function flat(id, level){
  return L.Operation({ layerId: id, kind: 'stroke', toolId: 'flatten',
    params: { mode: 'height', levelM: level * 100, direction: 'both' },
    payload: { radius: 14, hardness: 1, strength: 1, invert: false, dabs: [{ worldX: 16, worldZ: 16 }] } });
}
const ctx0 = (dir, maskTile) => ({ field: () => new T.HeightField(dir), resolveTip: () => null, resolveBake: () => null, maskTile });
const opLo = flat('lo', 0.6), opHi = flat('hi', 0.4), opAdd = L.Operation({ layerId: 'ad', kind: 'stroke', toolId: 'raise',
  payload: { radius: 14, strength: 1, invert: false, dabs: [{ worldX: 16, worldZ: 16 }] } });
function foldT(plan, maskTile){
  const dir = terrainWorld();
  L.TerrainCompositor.recompute(dir, plan, ctx0(dir, maskTile));
  return dir.heightCache.get(tm.tileId(0, 0, 0)).data;
}
const C = (16 * TS + 16);   //centre texel
{
  const lo = { layerId: 'lo', blend: 'replace', opacity: 1, mask: null, ops: [{ op: opLo }] };
  const hi = { layerId: 'hi', blend: 'replace', opacity: 1, mask: null, ops: [{ op: opHi }] };
  const solo = foldT([lo, hi]);
  H.ok(Math.abs(solo[C] - 0.4) < 0.02, '§3 sanity: replace stack ends at the top layer (' + solo[C].toFixed(3) + ')');

  //Isolated folder at 50%: result = ground + (top − ground)/2 = 0.2 + 0.1 = 0.3.
  const plan = [Object.assign({}, lo, { gpath: ['F'] }), Object.assign({}, hi, { gpath: ['F'] })];
  plan.groups = { F: { opacity: 0.5, mask: { type: 'none' }, maskRef: null } };
  const iso = foldT(plan);
  H.near(iso[C], 0.3, 0.02, '§3 isolated folder @50%: half-way from the ground to its composite');
  //Pass-through equivalent (opacity multiplied into each child): 0.2→0.4 (lo@.5)→0.4 (hi@.5) = 0.4.
  const pass = foldT([Object.assign({}, lo, { opacity: 0.5 }), Object.assign({}, hi, { opacity: 0.5 })]);
  H.ok(Math.abs(pass[C] - iso[C]) > 0.05, '§3 …which pass-through does NOT give (' + pass[C].toFixed(3) + ')');

  //A program with a folder at opacity 1 and no mask ≡ the flat fold, byte for byte.
  const p1 = [Object.assign({}, lo, { gpath: ['F'] }), Object.assign({}, hi, { gpath: ['F'] })];
  p1.groups = { F: { opacity: 1, mask: { type: 'none' }, maskRef: null } };
  H.sameBytes(foldT(p1), solo, '§3 an unmasked opaque folder is byte-identical to no folder');

  //Folder linked mask: left half 0 → untouched ground there.
  const ad = { layerId: 'ad', blend: 'add', opacity: 1, mask: null, ops: [{ op: opAdd }], gpath: ['F'] };
  const p2 = [ad]; p2.groups = { F: { opacity: 1, mask: { type: 'none' }, maskRef: { id: 'm', amount: 1, invert: false, enabled: true } } };
  const half = (ref, t) => { const o = new Float32Array(t.width * t.height); for(let i = 0; i < o.length; i++) o[i] = (i % t.width) < 16 ? 0 : 1; return o; };
  const gm = foldT(p2, half), open = foldT([Object.assign({}, ad, { gpath: [] })]);
  H.ok(Math.abs(gm[C - 2] - 0.2) < 1e-6 && Math.abs(gm[C + 2] - open[C + 2]) < 1e-6 && open[C + 2] > 0.21,
       '§3 a folder\'s linked mask gates its layers (left kept, right raised)');
}

//--- §4 texture (CPU fold) -------------------------------------------------------------------------
{
  const TC = L.TextureCompositor, n = 4;
  //bottom→top: base dirt(0), then folder [sand fill(1), rock fill(2)] at s = 0.5.
  const base = { isBase: true, opacity: 1, materialIdx: 0 };
  const sand = { fill: true, opacity: 1, materialIdx: 1 }, rock = { fill: true, opacity: 1, materialIdx: 2 };
  const iso = TC.foldTile([base, { group: 'begin', materialIdx: -1 }, sand, rock, { group: 'end', opacity: 0.5, materialIdx: -1 }], n);
  const w = (r, m) => { for(let s = 0; s < 4; s++) if(r.idx[s] === m) return r.splat[s] / 255; return 0; };
  H.near(w(iso, 2), 0.5, 0.01, '§4 isolated: rock (top of the folder) = 50%');
  H.near(w(iso, 1), 0, 0.01, '§4 isolated: sand is fully under rock inside the folder');
  H.near(w(iso, 0), 0.5, 0.01, '§4 isolated: the base shows through the folder\'s 50%');
  const pass = TC.foldTile([base, Object.assign({}, sand, { opacity: 0.5 }), Object.assign({}, rock, { opacity: 0.5 })], n);
  H.near(w(pass, 1), 0.25, 0.01, '§4 pass-through differs: sand 25% peeks through');
  //Folder mask/linked mask via coverage: 0 → folder invisible.
  const gated = TC.foldTile([base, { group: 'begin', materialIdx: -1 }, rock, { group: 'end', opacity: 1, coverage: new Float32Array(n), materialIdx: -1 }], n);
  H.near(w(gated, 0), 1, 0.01, '§4 a folder gated to 0 shows only what is below');
  //Plain stack through the new code = old flat result (bytes).
  const flatA = TC.foldTile([base, Object.assign({}, sand, { opacity: 0.7 }), Object.assign({}, rock, { opacity: 0.3 })], n);
  const flatB = TC.foldTile([base, { group: 'begin', materialIdx: -1 }, Object.assign({}, sand, { opacity: 0.7 }), Object.assign({}, rock, { opacity: 0.3 }), { group: 'end', opacity: 1, materialIdx: -1 }], n);
  H.sameBytes(flatB.splat, flatA.splat, '§4 an opaque unmasked folder = the flat fold (weights)');
  H.sameBytes(flatB.idx, flatA.idx, '§4 …and ids');
}

H.done('check-groups');
