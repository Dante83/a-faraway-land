//check-residue.js — the cut-residue fix. A feathered cut with captureDelta must:
//  1. clear the selection interior down to the pristine base (no leftover geometry),
//  2. record NO height-journal entries (the frozen delta asset replaces journaling),
//  3. replay EXACTLY: restoring the pre-transform state and re-applying the captured
//     asset (what recompute/reload do) must reproduce the live result per-texel.
const C = require('./common');

const ALand = C.loadRuntime();
const ramp = (wx, wz) => 0.2 + 0.3 * (wx / 256);                       //pristine base
const hill = (wx, wz) => {                                             //in-session paint
  const dx = wx - 100, dz = wz - 100;
  return 0.25 * Math.exp(-(dx * dx + dz * dz) / (2 * 18 * 18));
};
const world = C.makeWorld(ALand, ramp, hill);

const selection = { shapes: [{ kind: 'rect', op: 'add', feather: 12, minX: 70, minZ: 70, maxX: 130, maxZ: 130 }] };
const preState = C.snapshotTiles(world);

const cmd = world.engine.applySelectionTransform({
  field: world.field, selection, pivotX: 100, pivotZ: 100,
  dx: 0, dz: 0, mode: 'move', cutOnly: true, captureDelta: true
});

C.check(!!cmd, 'cut returned a command');
C.check(!!(cmd && cmd.deltaAsset), 'cut captured a delta asset');
C.check(world.director._heightJournal.size === 0, 'captured cut recorded no journal entries',
  `journal size ${world.director._heightJournal.size}`);

//1 — interior (full-weight region, selection inset by the feather band) is back at base.
let maxResidue = 0;
for(let wz = 80; wz <= 120; wz += 1.7){
  for(let wx = 80; wx <= 120; wx += 1.7){
    const d = Math.abs(C.readLod0(world, wx, wz) - ramp(wx, wz));
    if(d > maxResidue) maxResidue = d;
  }
}
C.check(maxResidue < 1e-3, 'cut interior cleared to pristine base', `max residue ${maxResidue.toExponential(2)}`);

const liveResult = C.snapshotTiles(world);

//3 — replay fidelity: restore the pre-cut surface (what earlier ops rebuild on reload),
//fresh session state, then re-apply the captured asset per tile — the replay path.
C.restoreTiles(world, preState);
world.director._compBase = {};
const asset = cmd.deltaAsset;
world.map.forEach((e, id) => {
  ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(world.director, e.tile, id, asset, 1);
});
const replayed = C.snapshotTiles(world);

const d0 = C.diffTiles(world, liveResult, replayed, 0);
C.check(d0.max < 1e-4, 'replayed cut matches live result at LOD-0', `max ${d0.max.toExponential(2)}`);
const d1 = C.diffTiles(world, liveResult, replayed, 1);
C.check(d1.mean < 5e-3 && d1.max < 0.03, 'replayed cut tracks live result at LOD-1 (box-averaged)',
  `mean ${d1.mean.toExponential(2)} max ${d1.max.toExponential(2)}`);

C.finish();
