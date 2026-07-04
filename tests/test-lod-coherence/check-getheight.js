//check-getheight.js — getHeightAt must be BILINEAR on the FINEST resident tile,
//matching the render pipeline (LinearFilter Float32 height textures interpolated by
//the vertex shader). Pins: exact values at texel centres, linear interpolation
//between them, continuity across tile seams, and coincident-texel agreement when
//residency degrades to a coarser lod (the object-drop / raycast wobble).
const C = require('./common');

const ALand = C.loadRuntime();
const pristine = (wx, wz) => 0.2 + 0.15 * Math.sin(wx * 0.04) * Math.cos(wz * 0.06) + 0.001 * wz;
const world = C.makeWorld(ALand, pristine);
const d = world.director;
const ts = world.tileSize, wpp0 = ts / (ts - 1);
const VR = 100;   //verticalRange [0,100]

//1. Texel centres: exact tile values (scaled to metres). Note the shared-border
//   case [0,1,127,64]: world x=128 resolves to tile (1,1) by floor, whose texel 0
//   carries the same edge-aligned value. (Points exactly ON the world max edge fall
//   to the over-hanging coarse root tile — pre-existing worldToTile floor semantics,
//   deliberately not sampled here.)
let maxD = 0;
for(const [tx, ty, px, py] of [[0, 0, 10, 20], [1, 0, 100, 5], [0, 1, 64, 64], [0, 1, 127, 64], [1, 1, 126, 126], [0, 0, 0, 0]]){
  const wx = tx * ts + px * wpp0, wz = ty * ts + py * wpp0;
  const tile = d.heightCache.get(world.tm.tileId(0, tx, ty));
  const want = tile.data[py * ts + px] * VR;
  const got = d.getHeightAt(wx, wz);
  maxD = Math.max(maxD, Math.abs(got - want));
}
C.check(maxD < 1e-9 * VR, 'texel centres return exact LOD-0 values', `maxDiff ${maxD}m`);

//2. Between texels: exact bilinear of the four neighbours.
{
  const tile = d.heightCache.get(world.tm.tileId(0, 0, 0));
  const fx = 33.3, fy = 47.8;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), u = fx - x0, v = fy - y0;
  const want = VR * (
    tile.data[y0 * ts + x0] * (1 - u) * (1 - v) + tile.data[y0 * ts + x0 + 1] * u * (1 - v) +
    tile.data[(y0 + 1) * ts + x0] * (1 - u) * v + tile.data[(y0 + 1) * ts + x0 + 1] * u * v);
  const got = d.getHeightAt(fx * wpp0, fy * wpp0);
  C.check(Math.abs(got - want) < 1e-9 * VR, 'between texels is exact bilinear', `diff ${Math.abs(got - want)}m`);
}

//3. Continuity across the LOD-0 tile seam at x=128 (shared border texel): sample a
//   dense transect and require steps no larger than the local slope allows.
{
  let maxStep = 0;
  let prev = d.getHeightAt(127.0, 100.0);
  for(let x = 127.0; x <= 129.0; x += 0.05){
    const h = d.getHeightAt(x, 100.0);
    maxStep = Math.max(maxStep, Math.abs(h - prev));
    prev = h;
  }
  //pristineFn slope is gentle (<1m per 0.05 step at VR=100); a seam fault jumps ~texel-scale.
  C.check(maxStep < 0.2, 'no step discontinuity across the tile seam', `maxStep ${maxStep}m`);
}

//4. Residency fallback: drop all LOD-0 tiles → finest resident is LOD-1. At
//   coincident texels the answer must be IDENTICAL (the invariant means residency
//   changes interpolation between texels, never values at them).
{
  const lod0Ids = [];
  world.map.forEach((e, id) => { if(e.tile.lod === 0) lod0Ids.push(id); });
  const at = [];   //coincident world positions = LOD-1 texel centres
  for(const [px, py] of [[10, 10], [64, 64], [100, 30]]){
    const lws = ts * 2, wpp1 = lws / (ts - 1);
    at.push([px * wpp1, py * wpp1]);
  }
  const before = at.map(([x, z]) => d.getHeightAt(x, z));
  const saved = lod0Ids.map(id => { const e = world.map.get(id); world.map.delete(id); return [id, e]; });
  const after = at.map(([x, z]) => d.getHeightAt(x, z));
  saved.forEach(([id, e]) => world.map.set(id, e));
  let worst = 0;
  for(let i = 0; i < at.length; i++) worst = Math.max(worst, Math.abs(before[i] - after[i]));
  C.check(worst < 1e-9 * VR, 'LOD-1 fallback agrees at coincident texels', `maxDiff ${worst}m`);
}

//5. Nothing resident → 0 (unchanged contract).
{
  const all = [];
  world.map.forEach((e, id) => all.push([id, e]));
  all.forEach(([id]) => world.map.delete(id));
  C.check(d.getHeightAt(100, 100) === 0, 'no resident tile returns 0');
  all.forEach(([id, e]) => world.map.set(id, e));
}

C.finish();
