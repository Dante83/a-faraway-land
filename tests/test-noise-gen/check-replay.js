//check-replay — a 'noise' op replays as bake machinery, end to end.
//
//Drives the REAL worker job (LayerReplayJob.run — the same code path a Web Worker
//executes) with a noise op whose grid is shipped in `bakes` keyed 'noise:'+action,
//and asserts the result is byte-identical to applying the NoiseField grid directly
//through applyBakeAssetToTile. Then the flatten equivalence: a kind:'bake' op
//referencing the SAME frozen grid must produce byte-identical tiles — flattening a
//noise layer changes its representation, never its heights. Unresolvable noise ops
//must replay as no-ops (matching unresolvable bakes).
const fs = require('fs');
const path = require('path');
const { ROOT, check, finish, byteEqual } = require('./common.js');

//Load the replay stack under a bare namespace (the worker's importScripts set,
//minus tools we don't exercise).
const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/LayerReplay.js',
  'src/js/runtime/layers/LayerReplayJob.js',
  'src/js/runtime/terrain/NoiseField.js'
];
const ALand = {};
for(const f of FILES){
  new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand);
}
const L = ALand.runtime.layers;
const NF = ALand.runtime.terrain.NoiseField;

//World: 256×256 m, tileSize 128 → LOD-0 2×2 + one LOD-1; vScale 100.
const TILE = 128, VSCALE = 100;
const pristine = (wx, wz) => 0.3 + 0.1 * Math.sin(wx * 0.02) + 0.0005 * wz;
function baseTiles(){
  const tiles = [];
  for(const [lod, tx, ty] of [[0,0,0],[0,1,0],[0,0,1],[0,1,1],[1,0,0]]){
    const lws = TILE * (1 << lod), wpp = lws / (TILE - 1);
    const data = new Float32Array(TILE * TILE);
    for(let py = 0; py < TILE; py++){
      for(let px = 0; px < TILE; px++){
        data[py * TILE + px] = pristine(tx * lws + px * wpp, ty * lws + py * wpp);
      }
    }
    tiles.push({ id: ALand.core.tileMath.tileId(lod, tx, ty), lod, x: tx, y: ty, width: TILE, height: TILE, data });
  }
  return tiles;
}

//The noise spec + its resolved grid (what the editor's _resolveNoiseField produces).
const payload = { noiseUid: 'nu1', type: 'mountains', seed: 5,
                  params: { scale: 50, amplitude: 30 }, resolution: 64, worldX: 256, worldZ: 256 };
const grid = NF.generate({ type: payload.type, seed: payload.seed, params: payload.params,
                           n: 64, worldX: 256, worldZ: 256, vScale: VSCALE });
const asset = { delta: grid, w: 64, h: 64, worldX: 256, worldZ: 256 };

function runJob(ops, bakes){
  return L.LayerReplayJob.run({
    tileSize: TILE, maxLod: 1, verticalRange: [0, VSCALE],
    tiles: baseTiles(), ops, tips: {}, bakes, boundary: false
  });
}

//--- noise op through the job == direct applyBakeAssetToTile ------------------------
{
  const op = L.Operation({ layerId: 'lyr', kind: 'noise', toolId: 'noise-gen', payload });
  const res = runJob([op], { ['noise:' + op.action]: asset });

  //Reference: direct apply over the same base tiles with a minimal director stub.
  const ref = {};
  const stub = {
    heightSource: { tileSize: TILE, maxLod: 1 },
    _onTilePreEdit(){}, _modifiedHeightTiles: new Set(),
    worldAuthority: { invalidateTile(){} }
  };
  for(const t of baseTiles()){
    L.LayerReplay.applyBakeAssetToTile(stub, t, t.id, asset, 1);
    ref[t.id] = t.data;
  }
  let all = true, tilesSeen = 0;
  for(const id in res.final.tiles){
    tilesSeen++;
    if(!byteEqual(res.final.tiles[id], ref[id])) all = false;
  }
  check(tilesSeen === 5, 'noise replay touches every resident tile', `${tilesSeen}/5`);
  check(all, 'noise replay == direct grid apply (byte-equal, every lod)');

  //--- flatten equivalence: a bake op over the same frozen grid is byte-identical ---
  const bop = L.Operation({ layerId: 'lyr', kind: 'bake', toolId: 'noise-gen',
                            payload: { bakeId: 'b1', noiseUid: 'nu1', resolution: 64, worldX: 256, worldZ: 256 } });
  const bres = runJob([bop], { b1: asset });
  let flatEq = true;
  for(const id in res.final.tiles){
    if(!byteEqual(res.final.tiles[id], bres.final.tiles[id])) flatEq = false;
  }
  check(flatEq, 'flatten equivalence: bake op over frozen grid is byte-identical');
}

//--- unresolvable noise op is a no-op ------------------------------------------------
{
  const op = L.Operation({ layerId: 'lyr', kind: 'noise', toolId: 'noise-gen', payload });
  const res = runJob([op], {});
  //No grid → applyBakeAssetToTile never ran → no coverage → empty snapshot.
  check(Object.keys(res.final.tiles).length === 0, 'unresolvable noise op replays as a no-op');
}

finish();
