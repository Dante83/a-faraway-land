//check-transform.js — a committed selection transform (move+rotate+scale with a
//frozen delta capture) must land the SAME coarse values on the live pass as its
//replay (applyBakeAssetToTile) and as a stream-in re-apply: the live pass now
//applies the captured grid to coarse tiles itself, so all three are one producer.
//The recompute/reload path (restore pre-state, re-apply the frozen delta) must
//reproduce the live result at EVERY lod.
const C = require('./common');

const ALand = C.loadRuntime();
const pristine = (wx, wz) => {
  const dx = wx - 95, dz = wz - 95;
  return 0.25 + 0.15 * (wz / 256) + 0.2 * Math.exp(-(dx * dx + dz * dz) / (2 * 14 * 14));
};
const world = C.makeWorld(ALand, pristine);
const apply = ALand.runtime.layers.LayerReplay.applyBakeAssetToTile;

const selection = { shapes: [{ kind: 'rect', op: 'add', feather: 8, minX: 70, minZ: 70, maxX: 120, maxZ: 120 }] };

//Pre-state for the replay half.
const preState = new Map();
world.map.forEach((e, id) => preState.set(id, e.tile.data.slice()));

const cmd = world.engine.applySelectionTransform({
  field: world.field, selection, pivotX: 95, pivotZ: 95,
  dx: 60, dz: 25, angle: Math.PI / 5, scale: 0.8, mode: 'move',
  captureDelta: true
});
C.check(!!cmd && !!cmd.deltaAsset, 'transform committed with a frozen delta asset');

//Snapshot the live result, restore pre-state, replay the frozen delta.
const liveState = new Map();
world.map.forEach((e, id) => liveState.set(id, e.tile.data.slice()));
world.map.forEach((e, id) => e.tile.data.set(preState.get(id)));
world.map.forEach((e, id) => apply(world.director, e.tile, id, cmd.deltaAsset, 1));

world.map.forEach((e, id) => {
  const live = liveState.get(id), replayed = e.tile.data;
  let maxD = 0;
  for(let i = 0; i < replayed.length; i++){
    const d = Math.abs(replayed[i] - live[i]);
    if(d > maxD) maxD = d;
  }
  C.check(maxD < 1e-5, `REPLAY: frozen delta reproduces live lod${e.tile.lod} tile (${e.tile.x},${e.tile.y})`, `maxDiff ${maxD}`);
});

//Undo the composite: every lod must return to its pre-transform state.
world.map.forEach((e, id) => e.tile.data.set(liveState.get(id)));
cmd.undo();
{
  let maxD = 0, badLod = -1;
  world.map.forEach((e, id) => {
    const want = preState.get(id);
    for(let i = 0; i < want.length; i++){
      const d = Math.abs(e.tile.data[i] - want[i]);
      if(d > maxD){ maxD = d; badLod = e.tile.lod; }
    }
  });
  C.check(maxD < 1e-6, 'UNDO: all lods restored to pre-transform state', `maxDiff ${maxD} (lod${badLod})`);
}

C.finish();
