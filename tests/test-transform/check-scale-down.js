//check-scale-down.js — scaling a selection DOWN must stay smooth (smallworld3 cross-hatch).
//  The minification filter snapped its averaging box to whole grid cells, so the effective
//  sample point jumped in whole-cell steps: a staircase on every slope, read as a hatch.
//  Scale a smooth hill ×0.55 and compare against the analytic shrunken hill.
const C = require('./common');

const ALand = C.loadRuntime();
const flat = () => 0.3;
const hill = (x, z) => 0.25 * Math.exp(-((x - 128) * (x - 128) + (z - 128) * (z - 128)) / (2 * 45 * 45));

const w = C.makeWorld(ALand, flat, hill);
w.director.mapJson.bounds.size = [256, 256];
const tiles = {}; w.map.forEach((e, id) => tiles[id] = e.tile.data.slice());
const lfield = new ALand.runtime.tools.LayerHeightField(w.director, tiles);
const S = 0.55;
w.engine.applySelectionTransform({ field: lfield, pivotX: 128, pivotZ: 128,
  selection: { shapes: [{ kind: 'rect', op: 'add', feather: 0, minX: 0, minZ: 0, maxX: 256, maxZ: 256 }] },
  dx: 0, dz: 0, angle: 0, scale: S, scaleX: S, scaleZ: S, scaleY: 1, mode: 'move', captureDelta: true });

let worstErr = 0, worstD2 = 0;
for(let z = 110; z <= 146; z += 0.5){
  const x = 128 + 18;      //on the flank, where a staircase shows
  const got = C.readLod0(w, x, z);
  const want = 0.3 + hill(128 + (x - 128) / S, 128 + (z - 128) / S);
  worstErr = Math.max(worstErr, Math.abs(got - want));
}
for(let x = 100; x <= 156; x += 1){
  const a = C.readLod0(w, x - 1, 120), b = C.readLod0(w, x, 120), c = C.readLod0(w, x + 1, 120);
  worstD2 = Math.max(worstD2, Math.abs(a - 2 * b + c));
}
C.check(worstErr < 0.004, 'scaled-down hill matches the analytic shrink', `max err ${worstErr.toFixed(5)}`);
C.check(worstD2 < 0.0015, 'no texel-scale ripple on the flank', `max |2nd diff| ${worstD2.toFixed(5)}`);
C.finish();
