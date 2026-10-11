//check-world-edge.js — select-all moves at the WORLD EDGE (small-world-5), plus Y scaling.
//  1. The world's last texel row/column (x or z = worldW) must move with everything else —
//     worldToTile maps it one tile past the end, so it used to be skipped: walls/trenches.
//  2. A small nudge of a hill that touches the edge must not leave a cliff strip along it:
//     the off-world source extends the edge row, fading over OFFWORLD_HOLD_M + OFFWORLD_FADE_M.
//  3. A long drag must NOT extrude the edge profile across the world (fade ⇒ base).
//  4. scaleY multiplies the layer's relief over base.
const C = require('./common');

const ALand = C.loadRuntime();
const FADE = ALand.runtime.tools.BrushEngine.OFFWORLD_HOLD_M + ALand.runtime.tools.BrushEngine.OFFWORLD_FADE_M;
const flat = () => 0.3;
//Ridge along x hugging the z = 0 edge (20% of range there), plus a bump on the x = 256 edge.
const ridge = (x, z) => 0.2 * Math.exp(-(z * z) / (2 * 30 * 30)) * Math.exp(-((x - 100) * (x - 100)) / (2 * 40 * 40));
const edgeBump = (x, z) => 0.15 * Math.exp(-((x - 256) * (x - 256) + (z - 160) * (z - 160)) / (2 * 20 * 20));
const relief = (x, z) => ridge(x, z) + edgeBump(x, z);

function freshWorld(){
  const w = C.makeWorld(ALand, flat, relief);
  w.director.mapJson.bounds.size = [256, 256];
  const tiles = {}; w.map.forEach((e, id) => tiles[id] = e.tile.data.slice());
  w.lfield = new ALand.runtime.tools.LayerHeightField(w.director, tiles);
  return w;
}
const ALL = { shapes: [{ kind: 'rect', op: 'add', feather: 0, minX: 0, minZ: 0, maxX: 256, maxZ: 256 }] };
function xf(w, o){
  return w.engine.applySelectionTransform(Object.assign({ field: w.lfield, selection: ALL, pivotX: 128, pivotZ: 128,
    dx: 0, dz: 0, angle: 0, scale: 1, mode: 'move', captureDelta: true }, o));
}

//1. Move the edge bump 40 m inward: the x = 256 column must drop to base like its neighbours.
{
  const w = freshWorld();
  xf(w, { dx: -40 });
  const edge = C.readLod0(w, 256, 160), inner = C.readLod0(w, 250, 160);
  C.check(Math.abs(edge - 0.3) < 0.01 && Math.abs(inner - 0.3) < 0.01, 'last texel column moved with the rest (no wall at x=256)',
    `x=256 ${edge.toFixed(4)}  x=250 ${inner.toFixed(4)}  base 0.3`);
  const moved = C.readLod0(w, 216, 160);
  C.check(Math.abs(moved - (0.3 + 0.15)) < 0.01, 'edge bump landed 40 m inward', moved.toFixed(4));
}
//2. Nudge the edge ridge 2.24 m inward: no cliff strip along z = 0.
{
  const w = freshWorld();
  xf(w, { dz: 2.24 });
  let worst = 0;
  for(let x = 60; x <= 140; x += 4){
    const a = C.readLod0(w, x, 0), b = C.readLod0(w, x, 4);
    worst = Math.max(worst, Math.abs(a - b));
  }
  C.check(worst < 0.005, 'small nudge leaves no cliff along the edge', `max |h(z=0) − h(z=4)| ${worst.toFixed(4)}`);
}
//3. Long drag (80 m): beyond the fade band the strip is back at base — no extruded ridge.
{
  const w = freshWorld();
  xf(w, { dz: 80 });
  const far = C.readLod0(w, 100, 80 - FADE - 4);
  C.check(Math.abs(far - 0.3) < 0.002, 'long drag fades to base past the band (no extrusion)', far.toFixed(4));
}
//4. Y-only scale ×2: the bump doubles over base, the footprint stays put.
{
  const w = freshWorld();
  xf(w, { scaleX: 1, scaleZ: 1, scaleY: 2, pivotX: 100, pivotZ: 0 });
  const pk = C.readLod0(w, 100, 0);
  C.check(Math.abs(pk - (0.3 + 0.4)) < 0.01, 'scaleY ×2 doubles the relief', `${pk.toFixed(4)} vs ${0.7}`);
}
C.finish();
