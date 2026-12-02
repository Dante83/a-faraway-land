//check-anim-instances — placed objects that PLAY a baked animation clip (2026-11-30).
//
//An InstancedMesh cannot skin or run a mixer, so an instance whose record carries
//`anim: {clip, speed, sync}` is drawn by ObjectInstancer as its OWN clone of the asset with its
//own AnimationMixer (the "animated instances" section). This drives the REAL instancer against the
//REAL three.js with a two-bone rigged mesh and checks:
//  · an animated instance takes no instanced slot, and gets a clone instead;
//  · clones have their OWN skeleton (cloning without the rebind makes every copy dance one rig);
//  · the clip actually moves the clone's bone, and only while it is shown;
//  · the clone sits where the instanced copy would (the cached transform);
//  · clearing `anim` puts it back on the instanced path and disposes the clone;
//  · the clone meshes are offered to the sun as casters, and picking finds the instance.
//
//Needs three.js: fetched once into tests/test-water-lbm/.cache (same as the GPU checks).
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { fetchThree } from '../test-water-lbm/gpu-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const THREE = await import(pathToFileURL(await fetchThree()).href);

let fails = 0;
const check = (ok, msg) => { console.log((ok ? '[ ok ] ' : '[FAIL] ') + msg); if(!ok) fails++; };
const near = (a, b, e) => Math.abs(a - b) <= (e ?? 1e-5);

const ALand = { core: {}, runtime: {} };
globalThis.ALand = ALand;
for(const f of ['src/js/core/tile-math.js', 'src/js/runtime/objects/ObjectLibrary.js', 'src/js/runtime/shading/ObjectMaterial.js', 'src/js/runtime/objects/ObjectInstancer.js'])
  new Function('ALand', 'THREE', fs.readFileSync(path.join(ROOT, f), 'utf8'))(ALand, THREE);
const OI = ALand.runtime.ObjectInstancer;

//A 2 m bar skinned to two bones; the clip swings the upper bone 90° about Z over 1 s.
function rigAsset(){
  const geo = new THREE.BoxGeometry(0.2, 2, 0.2, 1, 4, 1).translate(0, 1, 0);
  const pos = geo.attributes.position, n = pos.count;
  const si = new Uint16Array(n * 4), sw = new Float32Array(n * 4);
  for(let i = 0; i < n; i++){ si[i * 4] = pos.getY(i) > 1 ? 1 : 0; sw[i * 4] = 1; }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  const root = new THREE.Bone(); root.name = 'root';
  const upper = new THREE.Bone(); upper.name = 'upper'; upper.position.y = 1; root.add(upper);
  const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial());
  mesh.add(root); mesh.bind(new THREE.Skeleton([root, upper]));
  const scene = new THREE.Group(); scene.add(mesh);
  const q0 = new THREE.Quaternion(), q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
  const clip = new THREE.AnimationClip('Swing', 1, [
    new THREE.QuaternionKeyframeTrack('upper.quaternion', [0, 1], [...q0.toArray(), ...q1.toArray()])
  ]);
  return { id: 'rig', name: 'rig', scene, config: {}, _clips: [clip], animations: [{ name: 'Swing', duration: 1 }] };
}

const casterCalls = { full: 0, objects: 0 };
const director = {
  parentObject3D: new THREE.Group(),
  getHeightAt: () => 5,
  invalidateSunShadows(){ casterCalls.full++; },
  invalidateSunShadowMaps(){},
  invalidateSunShadowObjects(sunOnly){ casterCalls.objects++; if(sunOnly) casterCalls.sunOnly = (casterCalls.sunOnly || 0) + 1; else casterCalls.withLights = (casterCalls.withLights || 0) + 1; }
};
const asset = rigAsset();
const oi = new OI(director);
const resolve = () => asset;
//`anim: {clip: null}` = this copy stands still, overriding the asset's default (first clip).
const still = { id: 'a', assetId: 'rig', x: 10, z: 20, scale: 1, rotationY: 0, anim: { clip: null } };
const anim1 = { id: 'b', assetId: 'rig', x: 30, z: 40, scale: 1, rotationY: 0, anim: { clip: 'Swing', speed: 1, sync: true } };
const anim2 = { id: 'c', assetId: 'rig', x: 50, z: 60, scale: 1, rotationY: 0, anim: { clip: 'Swing', speed: 1, sync: true } };
oi.sync([{ layerId: 'L', instances: [still, anim1, anim2] }], resolve);

const entry = oi._byAsset.rig;
const lv0 = entry.levels[0];
check(lv0.count === 1 && lv0.slotInst[0] === still, 'only the still instance takes an instanced slot (count ' + lv0.count + ')');
const recB = entry._anim && entry._anim.byId.b, recC = entry._anim && entry._anim.byId.c;
check(!!recB && !!recC, 'each animated instance has its own clone');
check(recB && recB.root.parent === oi.group && recB.root.visible, 'the clone is in the instancer group and shown');

const skB = recB.meshes[0].skeleton, skC = recC.meshes[0].skeleton, skSrc = asset.scene.children[0].skeleton;
check(skB !== skC && skB !== skSrc, 'clones have their own skeletons');
check(skB.bones[1] !== skC.bones[1] && skB.bones[1] !== skSrc.bones[1], '…bound to their own bones');
let underRoot = false; recB.root.traverse((o) => { if(o === skB.bones[1]) underRoot = true; });
check(underRoot, '…which live inside the clone');

//Placement: the clone's root matrix is the instance's cached transform (ground at 5 m).
recB.root.updateMatrixWorld(true);
const p = new THREE.Vector3().setFromMatrixPosition(recB.root.matrixWorld);
check(near(p.x, 30) && near(p.z, 40) && near(p.y, 5, 1e-4), 'clone sits on the cached transform (' + p.x + ', ' + p.y + ', ' + p.z + ')');

//Play: half a second of ticks swings the upper bone ~45°.
const angle = (bone) => 2 * Math.acos(Math.min(1, Math.abs(bone.quaternion.w)));
oi._animT = 0; oi._animTick();   //prime the clock
const t0 = Date.now(); let ticks = 0;
while(Date.now() - t0 < 500){ const w = Date.now(); while(Date.now() - w < 16){} oi._animTick(); ticks++; }
const a = angle(skB.bones[1]);
check(a > 0.5 && a < 1.2, 'the clip swings the clone\'s bone (' + (a * 180 / Math.PI).toFixed(1) + '° after ~0.5 s)');
check(angle(skSrc.bones[1]) < 1e-6, 'the asset\'s own rig is untouched');
check(casterCalls.objects > 0 && casterCalls.objects < ticks, 'shadows refreshed while playing, throttled (' + casterCalls.objects + ' of ' + ticks + ' frames)');
check((casterCalls.sunOnly || 0) >= 1 && (casterCalls.withLights || 0) <= 1, 'the periodic refresh is SUN-ONLY: lamps\' shadow maps are not re-rendered for a waving flag (sun-only ' + (casterCalls.sunOnly || 0) + ', with lights ' + (casterCalls.withLights || 0) + ')');

//Casters + picking.
const casters = oi.animCasters([]);
check(casters.length === 2 && casters.includes(recB.meshes[0]), 'clone meshes are offered as sun casters');
const rc = new THREE.Raycaster(new THREE.Vector3(30, 5.5, 35), new THREE.Vector3(0, 0, 1));
const hit = oi.pickInstance(rc);
check(hit && hit.instance.id === 'b', 'picking a clone returns its instance (' + (hit && hit.instance.id) + ')');

//Hidden (erase preview) → clone hidden and NOT ticked.
oi.setHiddenIds({ b: 1 });
check(!recB.root.visible && entry._anim.byId.b === recB, 'a hidden instance hides its clone but keeps it');
const before = recB.action.time; oi._animTick(); const w2 = Date.now(); while(Date.now() - w2 < 20){} oi._animTick();
check(recB.action.time === before, 'a hidden clone is not ticked');
oi.setHiddenIds(null);
check(recB.root.visible, '…and comes back when shown');

//Staggered start: same clip, different ids → different phase.
const s1 = { id: 'light-1', assetId: 'rig', x: 1, z: 1, anim: { clip: 'Swing' } };
const s2 = { id: 'light-2', assetId: 'rig', x: 2, z: 2, anim: { clip: 'Swing' } };
oi.sync([{ layerId: 'L', instances: [still, s1, s2] }], resolve);
const e2 = oi._byAsset.rig;
check(!e2._anim.byId.b, 'instances that left the plan lose their clones');
check(e2._anim.byId['light-1'].action.time !== e2._anim.byId['light-2'].action.time, 'staggered by default: copies start at different times');

//Unknown clip / clearing anim → back to instanced.
const bogus = { id: 'd', assetId: 'rig', x: 3, z: 3, anim: { clip: 'NoSuchClip' } };
oi.sync([{ layerId: 'L', instances: [still, bogus] }], resolve);
const e3 = oi._byAsset.rig;
check(e3.levels[0].count === 2 && Object.keys(e3._anim.byId).length === 0, 'a clip the asset lacks (or none) draws instanced, clones disposed');

//--- ground conform, baked into the clone's rest geometry at the clip's first frame ----------
//Ground slopes 0.5 m per metre in +X. A 0.2 m-wide bar's bottom corners sit 0.1 m either side of
//its origin, so conformed they should land 0.05 m below / above the origin's ground height.
{
  const slopeDir = {
    parentObject3D: new THREE.Group(),
    getHeightAt: (x) => 5 + 0.5 * (x - 10),
    invalidateSunShadows(){}, invalidateSunShadowMaps(){}, invalidateSunShadowObjects(){}
  };
  const a2 = rigAsset(); a2.config = { conform: true, conformBlendM: 0.3 };
  const oi2 = new OI(slopeDir);
  const inst = { id: 'g', assetId: 'rig', x: 10, z: 10, scale: 1, rotationY: 0, anim: { clip: 'Swing', sync: true } };
  oi2.sync([{ layerId: 'L', instances: [inst] }], () => a2);
  const rec = oi2._byAsset.rig._anim.byId.g;
  const m = rec.meshes[0], src = a2.scene.children[0].geometry;
  check(m.geometry !== src && m.geometry.attributes.skinIndex === src.attributes.skinIndex,
        'conform gives the clone its own positions, sharing every other attribute');
  rec.root.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  let lo = null, hi = null;
  const pos = m.geometry.attributes.position;
  for(let k = 0; k < pos.count; k++){
    m.getVertexPosition(k, v); v.applyMatrix4(m.matrixWorld);
    if(v.y < 5.2){ if(v.x < 10 && (!lo || v.y < lo.y)) lo = v.clone(); if(v.x > 10 && (!hi || v.y > hi.y)) hi = v.clone(); }
  }
  check(lo && near(lo.y, 5 - 0.05, 2e-3), 'downhill foot welded to the slope (' + (lo && lo.y.toFixed(4)) + ', want 4.95)');
  check(hi && near(hi.y, 5 + 0.05, 2e-3), 'uphill foot welded to the slope (' + (hi && hi.y.toFixed(4)) + ', want 5.05)');
  let top = -1e9; for(let k = 0; k < pos.count; k++){ m.getVertexPosition(k, v); v.applyMatrix4(m.matrixWorld); if(Math.abs(v.x - 10) < 0.2) top = Math.max(top, v.y); }
  check(near(top, 7, 1e-3), 'above the blend band the model is untouched (top ' + top.toFixed(4) + ')');
  check(src.attributes.position.getY(0) === a2.scene.children[0].geometry.attributes.position.getY(0) &&
        Math.min(...Array.from({length: src.attributes.position.count}, (_, k) => src.attributes.position.getY(k))) === 0,
        'the asset\'s shared geometry is not bent');
  //Conform off → back on the shared geometry.
  a2.config = { conform: false };
  oi2.sync([{ layerId: 'L', instances: [Object.assign({}, inst)] }], () => a2);
  const rec2 = oi2._byAsset.rig._anim.byId.g;
  check(rec2 && rec2.meshes[0].geometry === src, 'conform off restores the shared geometry');
}

//--- blend shapes (2026-12-01): placing an animated GLB froze the editor -------------------
//THREE overrides InstancedMesh.updateMorphTargets() as a no-op, so an InstancedMesh on a geometry
//with morph targets had NO morphTargetInfluences, and WebGLMorphtargets.update threw on `.length`
//of undefined every frame ("l is undefined"). Ghost preview AND committed meshes must carry them.
{
  const a3 = rigAsset();
  const sm = a3.scene.children[0], g = sm.geometry;
  const tgt = g.attributes.position.clone(); tgt.name = 'Smile';
  g.morphAttributes.position = [tgt];
  sm.updateMorphTargets();   //as GLTFLoader does
  const oi3 = new OI(director);
  const okInf = (m) => Array.isArray(m.morphTargetInfluences) && m.morphTargetInfluences.length === 1;
  oi3.setPreviewInstances([{ id: 'p', assetId: 'rig', x: 1, z: 1 }], () => a3);
  check(oi3._previewMeshes.length > 0 && oi3._previewMeshes.every(okInf),
        'ghost preview InstancedMesh on blend-shape geometry has morphTargetInfluences');
  oi3.clearPreview();
  oi3.sync([{ layerId: 'L', instances: [
    { id: 's', assetId: 'rig', x: 2, z: 2 },
    { id: 'n', assetId: 'rig', x: 4, z: 4, anim: { clip: 'Swing', sync: true } }] }], () => a3);
  const e4 = oi3._byAsset.rig;
  check(e4.levels[0].meshes.length > 0 && e4.levels[0].meshes.every(okInf),
        'committed InstancedMesh on blend-shape geometry has morphTargetInfluences');
  check(!!e4._anim.byId.n && okInf(e4._anim.byId.n.meshes[0]), '…and the animated clone keeps its own');
}

//--- the ASSET's default (2026-12-01): a pirate flag placed with no per-copy anim stayed flat ------
//No `anim` on the instance → the asset's config.anim, else its FIRST clip. config.anim {clip:null}
//turns that off; an instance's own anim always wins.
{
  const oi3 = new OI(director);
  const a5 = rigAsset();
  const plain = { id: 'p', assetId: 'rig', x: 5, z: 5, scale: 1, rotationY: 0 };
  oi3.sync([{ layerId: 'L', instances: [plain] }], () => a5);
  let e5 = oi3._byAsset.rig;
  check(!!(e5._anim && e5._anim.byId.p) && e5.levels[0].count === 0,
        'no per-copy anim → plays the asset\'s first clip by default');
  a5.config.anim = { clip: null };
  const oi4 = new OI(director);
  oi4.sync([{ layerId: 'L', instances: [plain] }], () => a5);
  e5 = oi4._byAsset.rig;
  check(!(e5._anim && e5._anim.byId.p) && e5.levels[0].count === 1, 'asset default None → stands still (instanced)');
  const own = { id: 'q', assetId: 'rig', x: 6, z: 6, scale: 1, rotationY: 0, anim: { clip: 'Swing', speed: 2 } };
  const oi5 = new OI(director);
  oi5.sync([{ layerId: 'L', instances: [plain, own] }], () => a5);
  e5 = oi5._byAsset.rig;
  check(!!e5._anim.byId.q && !e5._anim.byId.p && e5._anim.byId.q.action.timeScale === 2,
        'a copy\'s own anim overrides the asset default');
  a5.config.anim = { clip: 'Swing', speed: 0.5 };
  const oi6 = new OI(director);
  oi6.sync([{ layerId: 'L', instances: [plain] }], () => a5);
  check(oi6._byAsset.rig._anim.byId.p.action.timeScale === 0.5, 'asset default speed applies');
}

console.log(fails ? '\n' + fails + ' FAILED' : '\nall animated-instance checks passed');
process.exit(fails ? 1 : 0);
