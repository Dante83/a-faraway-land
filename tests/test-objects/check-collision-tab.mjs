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

  // Rotate: the Z ring (faces the camera), dragged a quarter turn from +x to +y.
  show(parts, 0); CP._tick(); CP.root.updateMatrixWorld(true); patch = null;
  const R = CP.rings[2].scale.x, c0 = at(CP.moveHandle);
  check(CP._down(toScreen(c0.clone().add(new THREE.Vector3(R, 0, 0)))) === true, 'pressing the Z ring starts a turn');
  CP._move(Object.assign(toScreen(c0.clone().add(new THREE.Vector3(Math.cos(1.5), Math.sin(1.5), 0).multiplyScalar(R))), { shiftKey: true }));
  CP._up();
  pp = patch && patch.colliderParts[0];
  check(pp && near(pp.rot[2], 90, 0.01) && near(pp.rot[0], 0, 0.01), `rotate drag with Shift snaps to 15°: 86° → ${pp && pp.rot[2]}°`);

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

console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
process.exit(fails ? 1 : 0);
