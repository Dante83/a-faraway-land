//check-layer-scope.js — a selection transform moves ONLY the active layer's relief.
//Two 'add' layers over a pristine ramp: A = hill at (70,128), B = hill at (190,128).
//Move layer A by +40 m with a whole-world (implicit select-all) selection through
//LayerHeightField(A's isolated tiles). Expected:
//  • composite: A's hill now at x=110, B's hill untouched at x=190, old A site at base;
//  • the captured delta, replayed over A's ISOLATED result (what the fold does), gives
//    ramp + A-moved and nothing of B — reading the composite used to file B's negative
//    image into A (smallworld4: hide a layer → heights you never painted).
const C = require('./common');

const ALand = C.loadRuntime();
const ramp = (wx, wz) => 0.2 + 0.1 * (wz / 256);
const bump = (cx) => (wx, wz) => { const dx = wx - cx, dz = wz - 128; return 0.2 * Math.exp(-(dx * dx + dz * dz) / (2 * 10 * 10)); };
const hA = bump(70), hB = bump(190);
const world = C.makeWorld(ALand, ramp, (x, z) => hA(x, z) + hB(x, z));   //composite = ramp + A + B

//Layer A's isolated result (base + A only), per resident tile — the compositor cache entry.
const layerTiles = {};
world.map.forEach((e, id) => {
  const t = e.tile, lws = world.tileSize * (1 << t.lod), wpp = lws / (world.tileSize - 1), d = new Float32Array(t.data.length);
  for(let py = 0; py < world.tileSize; py++) for(let px = 0; px < world.tileSize; px++){
    const wx = t.x * lws + px * wpp, wz = t.y * lws + py * wpp;
    d[py * world.tileSize + px] = ramp(wx, wz) + hA(wx, wz);
  }
  layerTiles[id] = d;
});
const field = new ALand.runtime.tools.LayerHeightField(world.director, layerTiles);
const selection = { shapes: [{ kind: 'rect', op: 'add', feather: 0, minX: 0, minZ: 0, maxX: 256, maxZ: 256 }] };
const cmd = world.engine.applySelectionTransform({
  field, selection, pivotX: 128, pivotZ: 128, dx: 40, dz: 0, angle: 0, scale: 1, mode: 'move', captureDelta: true
});
C.check(!!(cmd && cmd.deltaAsset), 'transform captured a delta asset');

const at = (x) => C.readLod0(world, x, 128);
const close = (a, b) => Math.abs(a - b) < 0.01;
C.check(close(at(110), ramp(110, 128) + 0.2), 'layer A hill moved to x=110', at(110).toFixed(4));
C.check(close(at(70), ramp(70, 128)), 'old layer A site back at base', at(70).toFixed(4));
C.check(close(at(190), ramp(190, 128) + 0.2), 'layer B hill untouched at x=190', at(190).toFixed(4));
C.check(close(at(230), ramp(230, 128)), 'no copy of layer B dragged to x=230', at(230).toFixed(4));

//Replay A's delta over A's isolated result (B hidden): must be ramp + A-moved only.
let maxErr = 0;
world.map.forEach((e, id) => {
  const t = e.tile; if(t.lod !== 0) return;
  t.data.set(layerTiles[id]);
  ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(world.director, t, id, cmd.deltaAsset, 1);
});
for(let wx = 4; wx < 252; wx += 3) for(let wz = 100; wz < 156; wz += 3){
  const want = ramp(wx, wz) + bump(110)(wx, wz);
  maxErr = Math.max(maxErr, Math.abs(C.readLod0(world, wx, wz) - want));
}
C.check(maxErr < 0.01, 'layer A replayed alone = ramp + moved hill (no trace of B)', `max err ${maxErr.toExponential(2)}`);

C.finish();
