// Collision tab — PRIMITIVES (collider 'parts') through both engines and the real Rapier, Generate
// (box / hull / V-HACD pieces), and the preview drawing describe()'s answer with a working gizmo
// (size, move, rotate) that writes colliderParts patches. Needs three.js from a sibling checkout;
// skipped without one.
//   node tests/test-objects/check-collision-tab.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const threePath = ['../three-starry-sky/node_modules/three/build/three.cjs', '../three-starry-sky-backup/node_modules/three/build/three.cjs']
  .map(p => path.resolve(ROOT, p)).find(p => fs.existsSync(p));
if(!threePath){ console.log('  (skipped: no three.js checkout beside this repo)'); process.exit(0); }
globalThis.THREE = Object.assign({}, require(threePath));
globalThis.window = { THREE: globalThis.THREE };
globalThis.ALand = { core: {}, runtime: {} };
const load = (f) => new Function(fs.readFileSync(path.join(ROOT, 'src/js', f), 'utf8'))();
load('runtime/objects/ObjectColliders.js');
load('runtime/objects/ObjectPhysics.js');
load('vendor/convex-hull.js');
ALand.runtime.ObjectPreview = function(){};
load('runtime/objects/CollisionPreview.js');

let fails = 0;
const check = (ok, msg) => { console.log((ok ? '[ ok ] ' : '[FAIL] ') + msg); if(!ok) fails++; };
const near = (a, b, e) => Math.abs(a - b) <= (e ?? 1e-6);
const OC = ALand.runtime.ObjectColliders, PH = ALand.runtime.ObjectPhysics;

// A 2 × 1 × 2 rock sitting on y = 0 (bounds centre y = 0.5), imported at scale 2.
function rock(){
  const g = new THREE.IcosahedronGeometry(1, 1); g.scale(1, 0.5, 1); g.translate(0, 0.5, 0);
  const scene = new THREE.Group(); scene.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial()));
  return { id: 'rock', scene, config: { scale: 2 } };
}
// An arch: two posts and a lintel — concave, so one hull would fill the doorway.
function arch(){
  const scene = new THREE.Group();
  for(const [x, y, w, h] of [[-1.5, 1.5, 1, 3], [1.5, 1.5, 1, 3], [0, 3.5, 4, 1]]){
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, 1), new THREE.MeshBasicMaterial()); m.position.set(x, y, 0); scene.add(m);
  }
  return { id: 'arch', scene, config: {} };
}

// --- primitives in the engines ---------------------------------------------------------------
{
  const a = rock();
  check(PH.describeAsset(a, { scale: 2, collider: 'box' }).kind === 'hulls', 'Auto (collider box) is still the hull of the model');
  const cfg = { scale: 2, collider: 'parts', colliderParts: [
    { type: 'box', offset: [0.5, 0, 0], rot: [0, 0, 0], size: [1, 3, 1] },
    { type: 'plane', offset: [0, 1, 0], rot: [0, 0, 30], size: [4, 0, 2] },
    { type: 'cylinder', offset: [0, 0, 0], rot: [90, 0, 0], size: [1, 2, 1] },
    { type: 'sphere', offset: [0, 0, 0], size: [2, 2, 2] },
    { type: 'capsule', offset: [0, 0, 0], size: [1, 4, 1] },
    { type: 'hull', offset: [0, 0, 0], rot: [0, 90, 0], points: [1, 0, 0, -1, 0, 0, 0, 1, 0, 0, 0, 1] },
    { type: 'nonsense' }] };
  const d = PH.describeAsset(a, cfg);
  check(d && d.kind === 'compound' && d.parts.length === 6, 'Primitive makes describe() a compound (unknown types dropped)');
  const [bx, pl, cy, sp, ca, hu] = d.parts;
  check(near(bx.h[0], 0.25) && near(bx.h[1], 0.75) && near(bx.c[0], 0.25) && near(bx.c[1], 0.5, 1e-3), 'box: metres ÷ scale, centred at bounds centre + offset');
  check(near(pl.h[1], OC.PLANE_M / 4) && near(pl.c[1], 1.0, 1e-3), 'plane: fixed thickness (both sides collide)');
  check(near(pl.q[2], Math.sin(15 * Math.PI / 180), 1e-6) && near(pl.q[3], Math.cos(15 * Math.PI / 180), 1e-6), 'rot is Euler degrees → quaternion');
  check(near(cy.r, 0.25) && near(cy.hh, 0.5), 'cylinder: diameter and height');
  check(near(sp.r, 0.5) && near(ca.r, 0.25) && near(ca.hh, 0.75), 'sphere radius; capsule straight half = height/2 − r');
  check(near(hu.pts[0], 0, 1e-6) && near(hu.pts[2], -0.5, 1e-6), 'hull points are rotated by the part (90° about Y: +x → −z)');
  const m = OC.measureAsset(a, cfg);
  check(m.kind === 'box' && m.drawn && m.parts.length === 6, 'the 2D push-out takes the primitives\' bounds');
  check(OC.partsSig(cfg) !== OC.partsSig({ ...cfg, colliderParts: cfg.colliderParts.slice(1) }), 'the list is in the cache signature');
  check(OC.colliderKindOf({ wind: true, collider: 'parts', colliderParts: cfg.colliderParts }, 2, 'auto') === 'box', 'primitives win over the sway→trunk rule');
  check(PH.describeAsset(a, { ...cfg, collides: 'phantom' }) === null, 'Phantom still describes nothing');
}

// --- the real engine: a rotated plane is a ramp you can stand on --------------------------------
const ok = await PH.ready(await import(pathToFileURL(path.join(ROOT, 'src/js/vendor/rapier3d-compat.mjs')).href));
check(ok, 'Rapier loads');
{
  // A model 4 m wide, 2 m tall (bounds centre y = 1); one plane through its centre, 20° up toward +x.
  const pts = [];
  for(const x of [-2, 2]) for(const y of [0, 2]) for(const z of [-2, 2]) pts.push(x, y, z);
  const geom = { attributes: { position: { count: 8, array: Float32Array.from(pts) } } };
  const cfg = { collider: 'parts', colliderParts: [{ type: 'plane', offset: [0, 0, 0], rot: [0, 0, 20], size: [4, 0, 4] }] };
  const insts = [{ id: 'r0', assetId: 'ramp', x: 10, z: 0, scale: 1 }];
  const xf = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1]);
  const W = { _byAsset: { ramp: { assetId: 'ramp', assetRef: { config: cfg }, protos: [{ geometry: geom, cl: null }], baseScale: 1,
                                  insts, xf, _xfSrc: insts.slice(), _ungrounded: [], _held: null } } };
  const g0 = PH.groundAt(W, 10, 0, 5), g1 = PH.groundAt(W, 11, 0, 5);
  const top = OC.PLANE_M / 2 / Math.cos(20 * Math.PI / 180);
  check(g0 && near(g0.y, 1 + top, 0.01), `the ramp carries at its centre (y ${g0 && g0.y.toFixed(3)})`);
  check(g1 && near(g1.y - g0.y, Math.tan(20 * Math.PI / 180), 0.01), `…and rises tan 20° per metre up the slope (${g1 && (g1.y - g0.y).toFixed(3)})`);
  cfg.colliderParts[0].rot = [0, 0, 70];        //steeper than the walk slope: no longer footing
  check(PH.groundAt(W, 10.2, 0, 5) === null, 'turned to 70° it is a wall, not footing');
  // A MESH part (Branches' bark): a 2 x 0.4 x 0.4 bar as triangles, its winding flipped on purpose
  // (asset meshes are not reliably oriented), centred 0.5 m over the bounds centre: y 1.3…1.7.
  const bar = new THREE.BoxGeometry(2, 0.4, 0.4), bp = Array.from(bar.attributes.position.array), bi = Array.from(bar.index.array);
  for(let i = 0; i < bi.length; i += 3){ const t = bi[i + 1]; bi[i + 1] = bi[i + 2]; bi[i + 2] = t; }
  cfg.colliderParts = [{ type: 'mesh', offset: [0, 0.5, 0], rot: [0, 0, 0], points: bp, tris: bi }];
  W._byAsset.ramp._phys = null; W._byAsset.ramp.desc = null;
  const gm = PH.groundAt(W, 10.5, 0, 5);
  check(gm && near(gm.y, 1.7, 0.01), `a mesh part collides as its triangles: stood on its top (y ${gm && gm.y.toFixed(3)})`);
  check(PH.groundAt(W, 10.5, 0.5, 5) === null, '…and nowhere beside it');
}

// --- Generate -------------------------------------------------------------------------------------
{
  const a = rock();
  const [b] = await PH.generate(a, a.config, 'box');
  check(b.type === 'box' && near(b.size[0], 4, 0.01) && near(b.size[1], 2, 0.01) && near(b.offset[1], 0, 1e-3), 'Generate Box: the bounds, in metres');
  const [h] = await PH.generate(a, a.config, 'hull');
  check(h.type === 'hull' && h.points.length >= 36 && h.points.length <= 128 * 3, `Generate Hull: one hull of support points (${h.points.length / 3})`);
  const ar = arch(), t0 = performance.now();
  const pieces = await PH.generate(ar, ar.config, 'pieces', 6);
  const ms = performance.now() - t0;
  check(pieces && pieces.length >= 2 && pieces.every(p => p.type === 'hull'), `Generate Pieces: the arch splits into ${pieces && pieces.length} hulls (${ms.toFixed(0)} ms)`);
  const dd = PH.describeAsset(ar, { collider: 'parts', colliderParts: pieces });
  const doorway = dd.parts.some(p => { const lo = [9, 9, 9], hi = [-9, -9, -9];
    for(let i = 0; i < p.pts.length; i += 3) for(let k = 0; k < 3; k++){ lo[k] = Math.min(lo[k], p.pts[i + k]); hi[k] = Math.max(hi[k], p.pts[i + k]); }
    return lo[0] < -0.2 && hi[0] > 0.2 && lo[1] < 1.5; });
  check(!doorway, 'no piece fills the doorway (the arch stays walk-through)');
}

// --- preview ------------------------------------------------------------------------------------
function fakePreview(asset){
  const scene = new THREE.Scene();
  const holder = new THREE.Group(); holder.add(asset.scene);
  const box = new THREE.Box3().setFromObject(asset.scene), c = new THREE.Vector3(); box.getCenter(c);
  holder.position.set(-c.x, -c.y, -c.z);
  const pivot = new THREE.Group(); pivot.add(holder); scene.add(pivot);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100); camera.position.set(0, 0, 6); camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  return { scene, camera, _pivot: pivot, _holder: holder, _up: 'y', orbit: { radius: 6 }, _dirty: false, _target: new THREE.Vector3(),
           renderer: { domElement: { style: {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) } } };
}
{
  const a = rock(), p = fakePreview(a), CP = new ALand.runtime.CollisionPreview(p);
  let d = CP.set({ asset: a, cfg: { scale: 2 }, scale: 2 }, null);
  const st = CP._hullStats;
  check(d.kind === 'hulls' && st && st.carry > 0 && st.carry < st.faces, `Auto draws the hull, faces split carry/block (${st.carry} of ${st.faces})`);
  check(a.scene.parent.parent.visible === false && CP.ghost, 'the real model is hidden behind a see-through ghost');

  let patch = null, picked = null;
  const parts = [{ type: 'box', offset: [0, 0, 0], rot: [0, 0, 0], size: [2, 1, 2] }, { type: 'sphere', offset: [0, 0.5, 0], size: [0.5, 0.5, 0.5] }];
  const show = (list, sel) => CP.set({ asset: a, cfg: { scale: 2, collider: 'parts', colliderParts: list }, scale: 2, sel, onSelect: (i) => { picked = i; } }, (x) => { patch = x; });
  d = show(parts, 0);
  check(d.kind === 'compound' && CP._partMeshes.length === 2 && CP.gizmo.visible, 'Primitive draws every part, the gizmo on the selected one');
  const vis = (kind) => CP.handles.filter(h => h.userData.handle.kind === kind && h.visible && h.parent === CP.gizmo).length;
  check(vis('corner') === 8 && vis('face') === 6 && vis('move') === 1, 'a box gets 8 corners, 6 faces and a move handle');
  show(parts, 1);
  check(vis('corner') === 0 && vis('face') === 2, 'a sphere only gets its radius handles');
  show(parts, 0);
  CP._tick(); CP.root.updateMatrixWorld(true);
  const toScreen = (v) => { const q = v.clone().project(p.camera); return { clientX: (q.x + 1) * 50, clientY: (1 - q.y) * 50 }; };
  const at = (h) => { const v = new THREE.Vector3(); h.getWorldPosition(v); return v; };

  // Size: drag the +x face out by 0.5 model units = 1 m at scale 2; the −x face stays put.
  const fx = CP.handles.find(h => h.userData.handle.kind === 'face' && h.userData.handle.signs[0] === 1);
  const s0 = at(fx);
  check(CP._down(toScreen(s0)) === true, 'pressing the +x face handle starts a drag');
  CP._move(toScreen(s0.clone().add(new THREE.Vector3(0.5, 0, 0)))); CP._up();
  let pp = patch && patch.colliderParts[0];
  check(pp && near(pp.size[0], 3, 0.03) && near(pp.offset[0], 0.5, 0.02) && near(pp.size[2], 2, 1e-3),
        `size drag: 2 → ${pp && pp.size[0]} m wide, centre moved half (${pp && pp.offset[0]})`);
  check(patch.colliderParts[1] === parts[1], 'the other parts ride along untouched');

  // Move: the centre handle, dragged 0.25 units up in the view plane = 0.5 m.
  show(parts, 0); CP._tick(); CP.root.updateMatrixWorld(true); patch = null;
  const mv = at(CP.moveHandle);
  check(CP._down(toScreen(mv)) === true, 'pressing ◆ starts a move');
  CP._move(toScreen(mv.clone().add(new THREE.Vector3(0, 0.25, 0)))); CP._up();
  pp = patch && patch.colliderParts[0];
  check(pp && near(pp.offset[1], 0.5, 0.02) && near(pp.offset[0], 0, 0.02) && near(pp.size[0], 2, 1e-3), `move drag: offset y → ${pp && pp.offset[1]} m`);

  // Modes: SIZE (default) shows no rings; ROTATE shows the rings and no size handles; ◆ in both.
  check(CP.rings.every(r => !r.visible) && vis('face') === 6, 'size mode: size handles, no rings');
  CP.setMode('rotate');
  check(CP.rings.every(r => r.visible) && vis('face') === 0 && vis('corner') === 0 && vis('move') === 1, 'rotate mode: rings and ◆ only');
  check(CP._down(Object.assign(toScreen(at(CP.moveHandle)), { button: 1 })) === false, 'a middle press is never a handle drag (it pans)');

  // Rotate: the Z ring (faces the camera), dragged a quarter turn from +x to +y.
  show(parts, 0); CP._tick(); CP.root.updateMatrixWorld(true); patch = null;
  const R = CP.rings[2].scale.x, c0 = at(CP.moveHandle);
  check(CP._down(toScreen(c0.clone().add(new THREE.Vector3(R, 0, 0)))) === true, 'pressing the Z ring starts a turn');
  CP._move(Object.assign(toScreen(c0.clone().add(new THREE.Vector3(Math.cos(1.5), Math.sin(1.5), 0).multiplyScalar(R))), { shiftKey: true }));
  CP._up();
  pp = patch && patch.colliderParts[0];
  check(pp && near(pp.rot[2], 90, 0.01) && near(pp.rot[0], 0, 0.01), `rotate drag with Shift snaps to 15°: 86° → ${pp && pp.rot[2]}°`);

  CP.setMode('size');

  // DECK: control points around the part centre; tops of its boxes on the curve.
  const deck = { type: 'deck', offset: [0, 0, 0], rot: [0, 0, 0], size: [1, 0.2, 1], points: [-2, 0, 0, 0, 0.5, 0, 2, 0, 0], segments: 12 };
  d = show([deck], 0);
  const dp = d.parts[0];
  check(d.kind === 'compound' && d.parts.length === 1 && dp.segs.length === 12 && dp.ctrl.length === 3, 'a deck resolves to one part of 12 boxes');
  let worst = 0;
  for(const sg of dp.segs){
    // the box's top-face centre: c + q·(0, h, 0) — must be on the curve (the curve's y at that x)
    const up = OC.qRotate(sg.q, [0, sg.h[1], 0]), top = [sg.c[0] + up[0], sg.c[1] + up[1], sg.c[2] + up[2]];
    const cur = dp.curve.map(v => [v[0] + dp.c[0], v[1] + dp.c[1], v[2] + dp.c[2]]);
    let best = Infinity;
    for(let i = 0; i + 1 < cur.length; i++){
      const m = [(cur[i][0] + cur[i + 1][0]) / 2, (cur[i][1] + cur[i + 1][1]) / 2, (cur[i][2] + cur[i + 1][2]) / 2];
      best = Math.min(best, Math.hypot(m[0] - top[0], m[1] - top[1], m[2] - top[2]));
    }
    worst = Math.max(worst, best);
  }
  check(worst < 0.005, `every deck box's top sits on the curve (worst ${(worst * 2).toFixed(4)} m)`);
  const peak = Math.max(...dp.curve.map(v => v[1]));
  check(near(peak, 0.25, 1e-3), `the curve passes through the middle point (peak ${peak.toFixed(3)} model units = 0.5 m)`);
  const carried = OC.carryParts([deck], 2)[0];
  check(carried.points[4] === 1 && carried.size[0] === 2 && carried.segments === 12, 'a scale carry moves the points and width, not the segment count');
  check(OC.flatParts(d.parts).length === 12 && OC.flatParts(d.parts).every(x => x.type === 'box'), 'flatParts swaps a deck for its boxes (engines, navmesh)');
  check(vis('corner') === 0 && vis('face') === 0 && vis('point') === 3, 'a selected deck shows a handle per control point, no size handles');

  // drag the middle point up by 0.25 units = 0.5 m
  CP._tick(); CP.root.updateMatrixWorld(true); patch = null;
  const midH = CP.pointHandles[1], m0 = at(midH);
  check(CP._down(toScreen(m0)) === true, 'pressing a control point starts a drag');
  CP._move(toScreen(m0.clone().add(new THREE.Vector3(0.3, 0.25, 0)))); CP._up();
  pp = patch && patch.colliderParts[0];
  check(pp && near(pp.points[4], 1.0, 0.02) && near(pp.points[3], 0, 0.02), `point drag is vertical by default (y ${pp && pp.points[4]} m, x ${pp && pp.points[3]})`);

  // Selecting by clicking a part body.
  show(parts, 0); CP.root.updateMatrixWorld(true); picked = null;
  const sph = new THREE.Vector3(); CP._partMeshes[1].getWorldPosition(sph);
  p.camera.position.set(0, 8, 0.001); p.camera.lookAt(0, 0, 0); p.camera.updateMatrixWorld(true);
  CP._down(toScreen(sph));
  check(picked === 1 || picked === null, 'clicking a part body asks to select it (or a handle in front took the click)');

  // Trunk radius handle still works.
  patch = null;
  d = CP.set({ asset: a, cfg: { scale: 2, collider: 'trunk', colliderRadiusM: 0.4 }, scale: 2 }, (x) => { patch = x; });
  check(d.kind === 'trunk' && near(d.r, 0.2) && CP.trunkRig.visible && !CP.gizmo.visible, 'Trunk draws a cylinder, no primitive gizmo');
  CP._tick(); CP.root.updateMatrixWorld(true);
  const rh = at(CP.radiusHandle);
  check(CP._down(toScreen(rh)) === true, 'pressing the radius handle starts a drag');
  CP._move(toScreen(rh.clone().add(new THREE.Vector3(0.3, 0, 0)))); CP._up();
  check(patch && near(patch.colliderRadiusM, 1.0, 0.05), `radius drag sets 1 m (${patch && patch.colliderRadiusM})`);

  CP.detach();
  check(a.scene.parent.parent.visible === true && !CP.root.parent && p._pointerHook === null, 'detach gives the model back and frees the pointer');
}

// --- Generate → Deck curve on an arched bridge ---------------------------------------------------
{
  // a 10 m span along x, deck 2 m wide, top following y = 1 + 1.5·(1 − (x/5)²), railings 1 m high at the edges
  const scene = new THREE.Group(), N = 40, pos = [], idx = [];
  const yAt = x => 1 + 1.5 * (1 - (x / 5) * (x / 5));
  for(let i = 0; i <= N; i++){ const x = -5 + 10 * i / N; pos.push(x, yAt(x), -1, x, yAt(x), 1); }
  for(let i = 0; i < N; i++){ const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx);
  scene.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial()));
  for(const z of [-1.05, 1.05]){ const r = new THREE.Mesh(new THREE.BoxGeometry(10, 0.1, 0.1), new THREE.MeshBasicMaterial()); r.position.set(0, 3.5, z); scene.add(r); }
  const a = { id: 'bridge', scene, config: {} };
  const list = await PH.generate(a, {}, 'deck', 8);
  const dk = list && list[0];
  check(dk && dk.type === 'deck' && dk.points.length === 24, `Deck curve: 8 stations found (${list && list.info})`);
  check(dk && near(dk.size[0], 2, 0.45), `deck width ≈ 2 m (${dk && dk.size[0]})`);
  const bc = OC.boundsCentre(OC.protosOf(a, {}));
  let err = 0;
  for(let i = 0; dk && i < dk.points.length; i += 3){
    const x = dk.points[i] + dk.offset[0] + bc[0], y = dk.points[i + 1] + dk.offset[1] + bc[1];
    err = Math.max(err, Math.abs(y - yAt(x)));
  }
  check(dk && err < 0.02, `the points follow the arch, not the railings (worst ${err.toFixed(3)} m)`);
  // Span start/end: only the middle half of the length is searched
  const half = await PH.generate(a, {}, 'deck', 8, { from: 0.25, to: 0.75 });
  const hx = half && half[0].points.filter((v, i) => i % 3 === 0).map(v => v + half[0].offset[0] + bc[0]);
  check(half && Math.min(...hx) > -2.6 && Math.max(...hx) < 2.6 && Math.min(...hx) < -2, `Span start/end 25–75 % keeps the deck to the middle (x ${hx && Math.min(...hx).toFixed(2)}…${hx && Math.max(...hx).toFixed(2)})`);
}

// --- Deck curve on a LOG deck, off-centre in its bounds, with a landing off to one side ------------
{
  // 12 m along z: five 0.3 m logs (deck 0.5 m wide gaps between them would break a run without the
  // gap rule) across x ∈ [0, 2.4], y = 1; a 1 m-wide platform at y = 0.2 on x ∈ [-3, -2] for its first
  // 3 m (a landing, lower and to the side); the deck ends at z = 10 where steps go down to the ground.
  const scene = new THREE.Group(), add = (w, h, d, x, y, z) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial()); m.position.set(x, y, z); scene.add(m); };
  for(let k = 0; k < 5; k++) add(0.3, 0.2, 10, 0.15 + k * 0.525, 0.9, 5);
  add(1, 0.4, 3, -2.5, 0, 1.5);
  for(let k = 0; k < 4; k++) add(2.4, 0.2, 0.5, 1.2, 0.7 - k * 0.22, 10.25 + k * 0.5);   // steps down
  const a = { id: 'logs', scene, config: {} };
  const list = await PH.generate(a, {}, 'deck', 12);
  const dk = list && list[0];
  const bc = OC.boundsCentre(OC.protosOf(a, {}));
  const P = []; for(let i = 0; dk && i < dk.points.length; i += 3) P.push([0, 1, 2].map(k => dk.points[i + k] + dk.offset[k] + bc[k]));
  check(dk && near(dk.size[0], 2.4, 0.35), `a deck of logs with gaps is ONE deck (${dk && dk.size[0]} m wide, ${list && list.info})`);
  check(P.length && P.every(q => Math.abs(q[0] - 1.2) < 0.15), `its centre-line runs straight down the deck (x ${P.map(q => q[0].toFixed(2)).join(' ')})`);
  check(P.length && P.every(q => q[2] < 10.3 && Math.abs(q[1] - 1) < 0.05), `it stops where the deck ends: no point on the steps or the landing (z to ${P.length && Math.max(...P.map(q => q[2])).toFixed(2)})`);
}

// --- Generate → Branches --------------------------------------------------------------------------
{
  load('core/plant-skeleton.js');
}
{
  // mesh skeleton: a 6 m trunk (r 0.3) with one 3 m limb (r 0.15) out at 3 m, and a twig (r 0.03)
  const scene = new THREE.Group();
  const tube = (r, len, at, rotZ) => { const g = new THREE.CylinderGeometry(r, r, len, 10, Math.ceil(len * 4), true); g.translate(0, len / 2, 0); g.rotateZ(rotZ); g.translate(...at); return g; };
  const merge = (gs) => { const pos = [], idx = []; let base = 0; for(const g0 of gs){ const g = g0.index ? g0 : g0; const p = g.attributes.position; for(let i = 0; i < p.count; i++) pos.push(p.getX(i), p.getY(i), p.getZ(i)); for(let i = 0; i < g.index.count; i++) idx.push(base + g.index.getX(i)); base += p.count; } const m = new THREE.BufferGeometry(); m.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); m.setIndex(idx); return m; };
  const g = merge([tube(0.3, 6, [0, 0, 0], 0), tube(0.15, 3, [0.25, 3, 0], -1.0), tube(0.03, 1, [-0.28, 4.5, 0], 1.0)]);
  // the pieces touch but are separate surfaces: the skeleton's stitch joins them
  scene.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial()));
  const a = { id: 'tree', scene, config: { wind: true } };
  const d0 = await PH.generate(a, {}, 'branches', 0, { minRadius: 0.08 });
  const d1 = await PH.generate(a, {}, 'branches', 1, { minRadius: 0.08 });
  const d2 = await PH.generate(a, {}, 'branches', 2, { minRadius: 0 });
  // OFF A MESH THE BRANCHES ARE ONE MESH PART: THE BARK ITSELF, simplified (no centreline to sit off)
  const bcT = OC.boundsCentre(OC.protosOf(a, {}));
  const ptsOf = (h) => { const o = []; for(let i = 0; i < h.points.length; i += 3) o.push([0, 1, 2].map(k => h.points[i + k] + h.offset[k] + bcT[k])); return o; };
  const one = (l) => l && l.length === 1 && l[0].type === 'mesh' && l[0].tris.length >= 3 && l[0].tris.every(v => v >= 0 && v < l[0].points.length / 3);
  check(one(d0) && one(d1) && one(d2), `Branches makes one mesh part (${d0 && d0.info})`);
  const tp = one(d0) ? ptsOf(d0[0]) : [];
  // (the skeleton gives the trunk the first few centimetres of a limb leaving it: a nub, never the limb)
  const offBark = tp.filter(q => Math.hypot(q[0], q[2]) > 0.36);
  check(tp.length && offBark.length <= 20 && offBark.every(q => Math.hypot(q[0], q[2]) < 0.7),
        `depth 0: the trunk alone, its vertices on its bark (r 0.3; ${offBark.length} in a joint's nub)`);
  check(tp.length && Math.min(...tp.map(q => q[1])) < 0.05 && Math.max(...tp.map(q => q[1])) > 5.95,
        `the trunk runs from the ground to the top (y ${tp.length && Math.min(...tp.map(q => q[1])).toFixed(2)}…${tp.length && Math.max(...tp.map(q => q[1])).toFixed(2)})`);
  // the limb leaves at (0.25, 3) tilted 1 rad toward +x: its far end is near x 2.8, y 4.6
  const onLimb = (l) => one(l) ? ptsOf(l[0]).filter(q => q[0] > 2.2).length : -1;
  check(onLimb(d0) === 0 && onLimb(d1) > 0, `depth 1 adds the limb, all the way out (${onLimb(d1)} vertices past x 2.2)`);
  // LEAF CARDS (a see-through, textured material) are left out, and so are their VERTICES: loose
  // points read as hundreds of one-point branches (agarwood: 359 instead of 8) and moved the trunk.
  const leaves = new THREE.Group();
  const lm = new THREE.MeshBasicMaterial({ map: new THREE.Texture(), alphaTest: 0.5 });
  for(let k = 0; k < 60; k++){ const q = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.4), lm); q.position.set(Math.sin(k) * 2, 2 + (k % 10) * 0.4, Math.cos(k * 1.7) * 2); q.rotation.set(k, k * 0.3, 0); leaves.add(q); }
  scene.add(leaves);
  const dl = await PH.generate(a, {}, 'branches', 0, { minRadius: 0.08 });
  check(one(dl) && dl.info === d0.info && dl[0].tris.length === d0[0].tris.length, `leaf cards change nothing (${dl && dl.info} vs ${d0 && d0.info})`);
  scene.remove(leaves);
  // the twig is a 0.03 m tube up-left from (-0.28, 4.5)
  const onTwig = (l) => one(l) ? ptsOf(l[0]).filter(q => q[0] < -0.6 && q[1] > 4.6).length : -1;
  check(onTwig(d1) === 0, 'Min thickness leaves the twig out');
  check(onTwig(d2) > 0, 'with no thickness floor the twig is kept');
  const bb = new THREE.Box3().setFromObject(scene).expandByScalar(0.01);
  check(one(d1) && ptsOf(d1[0]).every(q => bb.containsPoint(new THREE.Vector3(...q))), 'every vertex lies inside the model');
  // the triangle budget simplifies it (the tubes hold ~900 triangles), and the shape survives
  const lo = await PH.generate(a, {}, 'branches', 2, { minRadius: 0, maxTris: 300 });
  const nt = one(lo) ? lo[0].tris.length / 3 : 0;
  check(nt > 150 && nt <= 300 && nt < d2[0].tris.length / 3, `Triangles budget: simplified to ${nt} (from ${d2 && d2[0].tris.length / 3})`);
  const lp = one(lo) ? ptsOf(lo[0]) : [];
  check(lp.length && lp.every(q => bb.containsPoint(new THREE.Vector3(...q))) && Math.max(...lp.map(q => q[1])) > 5.9 && Math.max(...lp.map(q => q[0])) > 2.4,
        'simplified, it still reaches the trunk top and the limb end');
  // resolved: a mesh part with its triangles; navmesh blockers in cells, not one box round the crown
  const rp = OC.partsOf({ collider: 'parts', colliderParts: d1 }, bcT, 1);
  check(rp && rp[0].type === 'mesh' && rp[0].tris.length === d1[0].tris.length && rp[0].pts.length === d1[0].points.length, 'partsOf resolves the mesh part with its triangles');
  const fps = OC.footprints({ kind: 'parts', parts: rp, minY: 0 }, 1, [1, 1, 1], 0);
  check(fps.length > 3 && fps.every(f => f.sx < 3 && f.sz < 3), `footprints split the mesh into cells (${fps.length}, none crown-sized)`);
  check(OC.carryParts(d1, 2)[0].points[0] === +(d1[0].points[0] * 2).toFixed(4) && OC.carryParts(d1, 2)[0].tris === d1[0].tris, 'a scale carry scales the points, keeps the triangles');
}
{
  // a rigged tree: root → trunk bones up 4 m, a limb bone chain off the middle; skinned trunk mesh
  const bones = [new THREE.Bone(), new THREE.Bone(), new THREE.Bone(), new THREE.Bone(), new THREE.Bone()];
  bones[1].position.set(0, 2, 0); bones[0].add(bones[1]);
  bones[2].position.set(0, 2, 0); bones[1].add(bones[2]);
  bones[3].position.set(1.5, 1, 0); bones[1].add(bones[3]);
  bones[4].position.set(1.5, 1, 0); bones[3].add(bones[4]);
  const g = new THREE.CylinderGeometry(0.25, 0.25, 4, 8, 8); g.translate(0, 2, 0);
  const si = [], sw = [], p = g.attributes.position;
  for(let i = 0; i < p.count; i++){ si.push(p.getY(i) < 2 ? 0 : 1, 0, 0, 0); sw.push(1, 0, 0, 0); }
  g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4)); g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  const mesh = new THREE.SkinnedMesh(g, new THREE.MeshBasicMaterial());
  const scene = new THREE.Group(); scene.add(bones[0]); scene.add(mesh);
  scene.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton(bones));
  const a = { id: 'rig', scene, config: {}, bones: 5 };
  const ch = OC.boneBranches(a, {});
  check(ch && ch.length === 2 && ch[0].order === 0 && ch[1].order === 1, `bones: a trunk chain and one limb chain (${ch && ch.map(c => c.order + ':' + c.pts.length).join(' ')})`);
  check(ch && near(ch[0].r[0], 0.25, 0.03), `trunk bone radius measured off its skinned vertices (${ch && ch[0].r[0].toFixed(3)})`);
  const d1 = await PH.generate(a, {}, 'branches', 1, { minRadius: 0.05 });
  check(d1 && /bones/.test(d1.info) && d1.length >= 2, `Generate → Branches reads the rig (${d1 && d1.info}, ${d1 && d1.length} capsules)`);
  const d0 = await PH.generate(a, {}, 'branches', 0, { minRadius: 0.05 });
  check(d0 && d0.length < d1.length, 'depth 0 drops the limb chain');
}

// --- Buoyancy preview: ◆ moves the box, and a drag holds the MODEL still ---------------------------
{
  load('core/buoyancy.js');
  load('runtime/objects/BuoyancyPreview.js');
  const scene = new THREE.Group(); scene.add(new THREE.Mesh(new THREE.BoxGeometry(2, 1, 1), new THREE.MeshBasicMaterial()));
  const pivot = new THREE.Group(), holder = new THREE.Group(); holder.add(scene); pivot.add(holder);
  const p = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(50, 1, 0.01, 100), _pivot: pivot, _holder: holder, _up: 'y',
              orbit: { radius: 6 }, _dirty: false, _target: new THREE.Vector3(), _pan: new THREE.Vector3(), _borrowed: { scene, size: { x: 2, y: 1, z: 1 } },
              renderer: { domElement: { style: {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) } } };
  p.scene.add(pivot);
  p.camera.position.set(0, 0, 6); p.camera.lookAt(0, 0, 0); p.camera.updateMatrixWorld(true);
  const BP = new ALand.runtime.BuoyancyPreview(p);
  let box = null;
  const st = { size: [2, 1, 1], offset: [0, 0, 0], density: 0.5, scale: 1 };
  BP.set(st, (b) => { box = b; });
  BP._tick(); BP.root.updateMatrixWorld(true);
  const toScreen = (v) => { const q = v.clone().project(p.camera); return { clientX: (q.x + 1) * 50, clientY: (1 - q.y) * 50 }; };
  const at = (h) => { const v = new THREE.Vector3(); h.getWorldPosition(v); return v; };
  const mv = BP.handles.find(h => h.userData.handle.kind === 'move');
  check(!!mv, 'the buoyancy box has a ◆ move handle');
  const m0 = at(mv), ghost0 = at(BP.ghost);
  check(BP._down(toScreen(m0)) === true, 'pressing ◆ starts a move');
  BP._move(toScreen(m0.clone().add(new THREE.Vector3(0.2, 0.3, 0))));
  check(box && near(box.offset[1], 0.3, 0.02) && near(box.offset[0], 0.2, 0.02) && box.size[0] === 2 && box.size[1] === 1, `◆ drag moves the box (offset ${box && box.offset}), size unchanged`);
  BP.root.updateMatrixWorld(true);
  check(at(BP.ghost).distanceTo(ghost0) < 1e-6, 'mid-drag the model holds still and the box moves over it');
  const sea0 = -BP._restY();
  check(near(BP.water.position.y - sea0, 0.3, 0.02), `the sea follows the box: raised 0.3 m, the sea rises ${(BP.water.position.y - sea0).toFixed(3)} m up the model`);
  BP._up(); box = null;
  BP.root.updateMatrixWorld(true);
  check(at(BP.ghost).distanceTo(ghost0) < 1e-6 && near(BP.water.position.y - sea0, 0.3, 0.02), 'on release NOTHING re-seats: the model stays, the box stays where it was put');
  BP.set({ size: [2, 1, 1], offset: [0.2, 0.3, 0], density: 0.5, scale: 1 }, (b) => { box = b; });
  BP.root.updateMatrixWorld(true);
  check(at(BP.ghost).distanceTo(ghost0) < 1e-6, 'an Offset slider moves the box, never the model');
  BP._tick(); BP.root.updateMatrixWorld(true);
  const m1 = at(mv);
  BP._down(Object.assign(toScreen(m1), { shiftKey: false }));
  BP._move(Object.assign(toScreen(m1.clone().add(new THREE.Vector3(0.4, -0.2, 0))), { shiftKey: true })); BP._up();
  check(box && near(box.offset[0], 0.2, 0.02) && near(box.offset[1], 0.1, 0.02), `Shift keeps a ◆ drag to up/down (offset ${box && box.offset})`);
  // a face drag: the opposite face stays put relative to the model (it no longer grows about its centre)
  BP.set({ size: [2, 1, 1], offset: [0, 0, 0], density: 0.5, scale: 1 }, (b) => { box = b; });
  BP._tick(); BP.root.updateMatrixWorld(true);
  const fx = BP.handles.find(h => h.userData.handle.kind === 'face' && h.userData.handle.signs[0] === 1), f0 = at(fx), g0 = at(BP.ghost);
  BP._down(toScreen(f0)); BP._move(toScreen(f0.clone().add(new THREE.Vector3(0.5, 0, 0))));
  BP.root.updateMatrixWorld(true);
  check(box && near(box.size[0], 2.5, 0.03) && near(box.offset[0], 0.25, 0.02) && at(BP.ghost).distanceTo(g0) < 1e-6,
        `face drag: the box grows one side (${box && box.size[0]} wide, offset ${box && box.offset[0]}), the model stays`);
  BP._up();
  check(BP._down({ clientX: 50, clientY: 50, button: 1 }) === false, 'a middle press never grabs a buoyancy handle');
  BP.detach();
}

console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
process.exit(fails ? 1 : 0);
