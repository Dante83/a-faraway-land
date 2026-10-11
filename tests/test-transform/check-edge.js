//check-edge.js — a selection that hangs OFF THE WORLD EDGE. The off-world part of the
//source has no data, so it must stamp with opacity ZERO (leave the destination alone);
//it used to stamp the ring-mean fill level and drag a giant flat crease into the world.
//Optional arg = a git ref whose BrushEngine to run instead (to show the pre-fix failure).
const { execSync } = require('child_process');
const C = require('./common');

const ref = process.argv[2];
const ALand = C.loadRuntime(ref ? { 'src/js/runtime/tools/BrushEngine.js':
  execSync(`git show ${ref}:src/js/runtime/tools/BrushEngine.js`, { cwd: C.ROOT }).toString() } : null);
const ramp = (wx, wz) => 0.2 + 0.25 * (wz / 256);
const hill = (wx, wz) => {
  const dx = wx - 20, dz = wz - 130;
  return 0.3 * Math.exp(-(dx * dx + dz * dz) / (2 * 8 * 8));
};
const world = C.makeWorld(ALand, ramp, hill);

//Rect straddles x = 0: 60 m of it is beyond the world's left edge.
const selection = { shapes: [{ kind: 'rect', op: 'add', feather: 4, minX: -60, minZ: 100, maxX: 40, maxZ: 160 }] };
const pre = C.snapshotTiles(world);
const cmd = world.engine.applySelectionTransform({
  field: world.field, selection, pivotX: -10, pivotZ: 130,
  dx: 120, dz: 0, angle: 0, scale: 1, mode: 'move', captureDelta: true
});
C.check(!!cmd, 'transform returned a command');

//Where the OFF-WORLD source lands (dest x ≈ 60..118): must be untouched.
let maxD = 0;
for(let wz = 106; wz <= 154; wz += 1.7){
  for(let wx = 66; wx <= 112; wx += 1.7){
    const before = (() => { const save = C.snapshotTiles(world); C.restoreTiles(world, pre);
      const v = C.readLod0(world, wx, wz); C.restoreTiles(world, save); return v; })();
    const d = Math.abs(C.readLod0(world, wx, wz) - before);
    if(d > maxD) maxD = d;
  }
}
C.check(maxD < 1e-4, 'off-world part of the selection stamps nothing', `max change ${maxD.toExponential(2)}`);

//The IN-world part still moves: the hill (x=20) lands at x=140.
const got = C.readLod0(world, 140, 130), want = ramp(140, 130) + 0.3;
C.check(Math.abs(got - want) < 0.02, 'in-world part still moved', `got ${got.toFixed(4)} expected ${want.toFixed(4)}`);

C.finish();
