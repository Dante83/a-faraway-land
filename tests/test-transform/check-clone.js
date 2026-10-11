//check-clone.js — the Clone tool copies the ACTIVE LAYER only, and clones outward along a drag.
//Two 'add' layers over a pristine ramp: A (active) = a long wavy ridge band + a hill at
//(60,128); B = a hill at (190,128). Composite = ramp + A + B.
//  1. Sourcing at B's hill copies NOTHING onto A (A has no relief there) — it used to copy the
//     composite, i.e. B's hill, into A.
//  2. Sourcing at A's hill lays A's hill down re-seated on the destination's base.
//  3. A long drag with a SMALL brush clones outward from the first dab (offset fixed for the
//     drag): far along the path the copy matches A at (dst + offset), not the patch around S.
//  4. Replaying the filed op over A's isolated surface (what the fold does) reproduces the
//     live result in layer space.
const C = require('./common');

const ALand = C.loadRuntime();
const T = ALand.runtime.tools;
const ramp = (x, z) => 0.2 + 0.1 * (z / 256);
const hill = (cx, cz, a) => (x, z) => a * Math.exp(-((x - cx) * (x - cx) + (z - cz) * (z - cz)) / (2 * 10 * 10));
const band = (x, z) => (z > 180 && z < 230) ? 0.05 * (1 + Math.sin(x / 9)) * Math.sin((z - 180) / 50 * Math.PI) : 0;
const hA = hill(60, 128, 0.2), hB = hill(190, 128, 0.2);
const A = (x, z) => hA(x, z) + band(x, z);

function setup(){
  const w = C.makeWorld(ALand, ramp, (x, z) => A(x, z) + hB(x, z));
  w.director.paintStroke = (o) => w.engine.applyStroke(o);
  //Layer A's isolated surface per tile (the compositor cache entry).
  const layerTiles = {};
  w.map.forEach((e, id) => {
    const t = e.tile, lws = w.tileSize * (1 << t.lod), wpp = lws / (w.tileSize - 1), d = new Float32Array(t.data.length);
    for(let py = 0; py < w.tileSize; py++) for(let px = 0; px < w.tileSize; px++){
      const x = t.x * lws + px * wpp, z = t.y * lws + py * wpp; d[py * w.tileSize + px] = ramp(x, z) + A(x, z);
    }
    layerTiles[id] = d;
  });
  const pre = {}; w.map.forEach((e, id) => pre[id] = e.tile.data.slice());   //pre-drag composite
  w.layerTiles = layerTiles;
  w.source = w.engine.buildLayerCloneSource(w.field, (id) => layerTiles[id], (id) => pre[id]);
  return w;
}
//One drag: dabs along a line, offset fixed at the first dab (what the bridge does).
function drag(w, src, from, to, radius, step){
  const off = { x: src.x - from.x, z: src.z - from.z }, dabs = [];
  const L = Math.hypot(to.x - from.x, to.z - from.z), n = Math.max(1, Math.round(L / step));
  for(let i = 0; i <= n; i++){
    const d = { worldX: from.x + (to.x - from.x) * i / n, worldZ: from.z + (to.z - from.z) * i / n };
    dabs.push(d);
    w.engine.applyStroke({ tool: T.registry.get('stamp'), field: w.field, worldX: d.worldX, worldZ: d.worldZ,
      radius, strength: 1, hardness: 1, cloneOffset: off, cloneSourceSnapshot: w.source });
  }
  return { off, dabs };
}
const close = (a, b, e) => Math.abs(a - b) < (e || 0.004);
//C.readLod0 reads the NEAREST texel: compare against the field at that texel's true position.
const TS = 128, WPP = TS / (TS - 1);
const tex = (v) => { const t = Math.min(1, Math.floor(v / TS)); return t * TS + Math.round((v - t * TS) / WPP) * WPP; };

//1. Source at B's hill → nothing copied.
{
  const w = setup();
  drag(w, { x: 190, z: 128 }, { x: 128, z: 60 }, { x: 128, z: 60 }, 14, 4);
  const got = C.readLod0(w, 128, 60), want = ramp(128, 60) + A(128, 60);
  C.check(close(got, want), 'cloning from another layer\'s hill copies nothing', `${got.toFixed(4)} vs ${want.toFixed(4)}`);
}
//2. Source at A's hill → A's hill, on the destination base.
{
  const w = setup();
  drag(w, { x: 60, z: 128 }, { x: 128, z: 60 }, { x: 128, z: 60 }, 14, 4);
  const got = C.readLod0(w, 128, 60), want = ramp(128, 60) + 0.2;
  C.check(close(got, want), 'own-layer hill cloned and re-seated on the destination base', `${got.toFixed(4)} vs ${want.toFixed(4)}`);
  const b = C.readLod0(w, 190, 128);
  C.check(close(b, ramp(190, 128) + 0.2), 'other layer untouched', b.toFixed(4));
}
//3 + 4. Long drag, small brush: clones outward from the first dab; replay reproduces it.
{
  const w = setup();
  const src = { x: 20, z: 205 }, from = { x: 20, z: 120 }, to = { x: 230, z: 120 };
  const { off, dabs } = drag(w, src, from, to, 6, 3);
  let worst = 0;
  for(let x = 30; x <= 225; x += 5){
    const got = C.readLod0(w, x, 120), X = tex(x), Z = tex(120);
    const want = ramp(X, Z) + A(X + off.x, Z + off.z) + hB(X, Z);
    worst = Math.max(worst, Math.abs(got - want));
  }
  C.check(worst < 0.0005, 'small-brush drag clones outward along its whole length', `max err ${worst.toFixed(5)}`);
  const live = {}; w.map.forEach((e, id) => live[id] = e.tile.data.slice());
  //Replay: tiles reset to A's isolated surface, the op replayed, then B added back.
  w.map.forEach((e, id) => e.tile.data.set(w.layerTiles[id]));
  const op = { kind: 'stroke', toolId: 'stamp', layerId: 'A', params: {},
    payload: { radius: 6, strength: 1, flow: 1, hardness: 1, mode: 'geom', cloneOffset: off, dabs } };
  ALand.runtime.layers.LayerReplay.replay(w.director, [{ op, opacity: 1 }], { field: () => w.field });
  let rworst = 0;
  for(let x = 30; x <= 225; x += 2) for(let z = 112; z <= 128; z += 2){
    const got = C.readLod0(w, x, z) + hB(tex(x), tex(z));
    const liveV = (() => { const keep = {}; w.map.forEach((e, id) => { keep[id] = e.tile.data; e.tile.data = live[id]; });
      const v = C.readLod0(w, x, z); w.map.forEach((e, id) => { e.tile.data = keep[id]; }); return v; })();
    rworst = Math.max(rworst, Math.abs(got - liveV));
  }
  C.check(rworst < 1e-4, 'replayed op (layer alone) + other layer = live result', `max ${rworst.toExponential(2)}`);
}
C.finish();
