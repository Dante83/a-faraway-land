//check-fidelity.js — replay fidelity of a full move+rotate+scale commit. The frozen
//delta asset must reproduce the live result exactly at LOD-0 (grid cells sit on texel
//centres) and track it at LOD-1 through the box-average downsample, after restoring
//the pre-transform state — the recompute/reload path. Also asserts the move's cut
//half cleared the source region (the "leaves a copy behind" residue).
const C = require('./common');

const ALand = C.loadRuntime();
const ramp = (wx, wz) => 0.2 + 0.25 * (wz / 256);
const hill = (wx, wz) => {
  const dx = wx - 95, dz = wz - 95;
  return 0.22 * Math.exp(-(dx * dx + dz * dz) / (2 * 14 * 14));
};
const world = C.makeWorld(ALand, ramp, hill);

const selection = { shapes: [{ kind: 'rect', op: 'add', feather: 10, minX: 70, minZ: 70, maxX: 120, maxZ: 120 }] };
const preState = C.snapshotTiles(world);
const xf = { dx: 70, dz: 40, angle: 35 * Math.PI / 180, scale: 1.4 };

const cmd = world.engine.applySelectionTransform({
  field: world.field, selection, pivotX: 95, pivotZ: 95,
  dx: xf.dx, dz: xf.dz, angle: xf.angle, scale: xf.scale, mode: 'move', captureDelta: true
});

C.check(!!(cmd && cmd.deltaAsset), 'transform captured a delta asset');
C.check(world.director._heightJournal.size === 0, 'captured transform recorded no journal entries');

//Cut half: the vacated source interior is back at base.
let maxResidue = 0;
for(let wz = 78; wz <= 112; wz += 1.3){
  for(let wx = 78; wx <= 112; wx += 1.3){
    const d = Math.abs(C.readLod0(world, wx, wz) - ramp(wx, wz));
    if(d > maxResidue) maxResidue = d;
  }
}
C.check(maxResidue < 1e-3, 'moved-from region cleared to base', `max residue ${maxResidue.toExponential(2)}`);

//Stamp half: the hill peak landed at the forward-mapped location with the source's
//height contribution re-seated on the destination base.
const fwd = (x, z) => {
  const ca = Math.cos(xf.angle), sa = Math.sin(xf.angle);
  const ox = x - 95, oz = z - 95;
  return { x: 95 + xf.scale * (ca * ox - sa * oz) + xf.dx, z: 95 + xf.scale * (sa * ox + ca * oz) + xf.dz };
};
const peak = fwd(95, 95);
const stamped = C.readLod0(world, peak.x, peak.z);
const expected = ramp(peak.x, peak.z) + 0.22;   //dest base + the hill's peak contribution
C.check(Math.abs(stamped - expected) < 0.02, 'stamped peak re-seated on destination base',
  `got ${stamped.toFixed(4)} expected ${expected.toFixed(4)} at (${peak.x.toFixed(1)}, ${peak.z.toFixed(1)})`);

const liveResult = C.snapshotTiles(world);

//Replay: restore pre-state, fresh session, apply the asset — must match the live commit.
C.restoreTiles(world, preState);
world.director._compBase = {};
world.map.forEach((e, id) => {
  ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(world.director, e.tile, id, cmd.deltaAsset, 1);
});
const replayed = C.snapshotTiles(world);

const d0 = C.diffTiles(world, liveResult, replayed, 0);
C.check(d0.max < 1e-4, 'replayed transform matches live result at LOD-0', `max ${d0.max.toExponential(2)}`);
const d1 = C.diffTiles(world, liveResult, replayed, 1);
C.check(d1.mean < 5e-3 && d1.max < 0.05, 'replayed transform tracks live result at LOD-1',
  `mean ${d1.mean.toExponential(2)} max ${d1.max.toExponential(2)}`);

C.finish();
