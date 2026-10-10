//check-float.js — ObjectFloat: a buoyant instance hands its pose to a-water's `buoyant` and takes
//it back every frame.
//
//THE RISK IS ALL FRAMES. Four of them meet here — the asset's corrected frame (where the box
//offset is measured from its bounds centre), the instancer's ORIGIN space (its group can be
//translated off the world origin), the world (where a-water's entity lives, a direct scene
//child), and the body frame (box centre, unit scale). Get one hop wrong and the boat floats a
//metre beside its own hull, or a group offset away. So this drives the real module with REAL
//matrix maths (three.js from a sibling checkout — skipped if there is none), a fake sea and a
//fake A-Frame, and checks positions, not code paths.
const path = require('path');
const fs = require('fs');

const candidates = ['../../../three-starry-sky/node_modules/three/build/three.cjs',
                    '../../../three-starry-sky-backup/node_modules/three/build/three.cjs'];
const threePath = candidates.map(p => path.resolve(__dirname, p)).find(p => fs.existsSync(p));
if(!threePath){ console.log('  (skipped: no three.js checkout beside this repo)'); process.exit(0); }
global.THREE = require(threePath);
global.ALand = {core: {}, runtime: {}};
require(path.resolve(__dirname, '../../src/js/core/buoyancy.js'));
require(path.resolve(__dirname, '../../src/js/runtime/objects/ObjectFloat.js'));

let fails = 0, passes = 0;
function ok(cond, msg){ if(cond){ passes++; console.log('  ✓ ' + msg); } else { fails++; console.log('  ✗ ' + msg); } }
const v3 = (x, y, z) => new THREE.Vector3(x, y, z);
const close = (a, b, eps) => a.distanceTo(b) <= (eps || 1e-4);
const fmt = (v) => '(' + [v.x, v.y, v.z].map(n => n.toFixed(3)).join(', ') + ')';

//--- fake A-Frame: an entity is an object3D posed from its position/rotation attributes ---------
const appended = [];
global.document = {createElement: function(){
  const el = {attrs: {}, object3D: new THREE.Object3D(), parentNode: null,
    setAttribute(k, v){ this.attrs[k] = v; }};
  return el;
}};
const sceneEl = {appendChild(el){
  const p = el.attrs.position.split(' ').map(Number);
  const r = (el.attrs.rotation || '0 0 0').split(' ').map(Number).map(d => d * Math.PI / 180);
  el.object3D.position.set(p[0], p[1], p[2]);
  el.object3D.rotation.set(r[0], r[1], r[2], 'YXZ');
  el.parentNode = this; appended.push(el);
}, removeChild(el){ el.parentNode = null; appended.splice(appended.indexOf(el), 1); }};
global.AFRAME = {components: {buoyant: {}}, scenes: [sceneEl]};
//Wet west of x = 50, dry east of it.
global.ARestlessOcean = {waveField: {}, getWaterStateAt: (x) => ({status: x > 50 ? 'dry' : 'wet'})};

//--- the instancer as ObjectFloat sees it --------------------------------------------------------
//An asset whose mesh sits ABOVE its origin (bounds centre at y = 0.5), Z-up so the correction is
//exercised, with the box raised 0.2 m off the bounds centre and an import scale of 2.
const geo = new THREE.BoxGeometry(2, 1, 1).translate(0, 0, 0.5);       //Z-up: "up" is +Z
const asset = {scene: new THREE.Mesh(geo),
               config: {upAxis: 'z', scale: 2, buoyant: true,
                        buoyancy: {size: [4, 2, 2], offset: [0, 0.2, 0], density: 0.5}},
               size: {x: 2, y: 1, z: 1}};
const group = new THREE.Group();
group.position.set(10, 0, 0);                    //origin space ≠ world
group.updateMatrixWorld(true);
const insts = [{id: 'wet', x: 5, z: 0}, {id: 'dry', x: 90, z: 0}];
const entry = {assetRef: asset, insts: insts, baseScale: 2, _xfSrc: insts.slice(),
               xf: new Float32Array(32), sph: new Float32Array(8)};
//Placed: yawed 30°, origin space (5, −1, 0) and (90, −1, 0), scale 2 (= baseScale × 1).
const yaw = new THREE.Quaternion().setFromAxisAngle(v3(0, 1, 0), Math.PI / 6);
const corr = new THREE.Quaternion().setFromAxisAngle(v3(1, 0, 0), -Math.PI / 2);
const placed = (x) => new THREE.Matrix4().compose(v3(x, -1, 0), yaw, v3(2, 2, 2));
placed(5).toArray(entry.xf, 0);
placed(90).toArray(entry.xf, 16);
const instancer = {group: group, _byAsset: {boat: entry}};

const F = new ALand.runtime.ObjectFloat(instancer);
F.tick();

console.log('spawn');
ok(appended.length === 1, 'one body: the wet instance floats, the dry one stays parked (' + appended.length + ')');
ok(entry._held && entry._held[0] === 1 && !entry._held[1], 'only the floating instance is held from the instancer');
//Expected box centre in the world: bounds centre in the corrected frame is (0, 0.5, 0) — the
//mesh's +Z half-metre turned to +Y — plus offset / import scale, through the placed matrix, plus
//the group.
const cenAsset = v3(0, 0.5 + 0.2 / 2, 0);
const want = cenAsset.clone().applyMatrix4(placed(5)).add(group.position);
const el = appended[0];
ok(close(el.object3D.position, want), 'body sits at the box centre in WORLD space ' + fmt(el.object3D.position) + ' vs ' + fmt(want));
//The placed scale of 2 IS the import scale (baseScale), which the authored box already includes,
//so this instance's own scale is 1 and the box goes over as authored.
ok(/size: 4\.0000 2\.0000 2\.0000/.test(el.attrs.buoyant),
   'a-water gets the authored box (import scale is already in it): ' + el.attrs.buoyant);
ok(/density: 0\.4878/.test(el.attrs.buoyant), 'and density relative to the sea (0.5 / 1.025)');
const q = el.object3D.quaternion;
ok(Math.abs(Math.abs(q.dot(yaw)) - 1) < 1e-6, 'body faces the way the instance was placed');
void corr;

console.log('ride');
//a-water lifts the body 0.4 m, drifts it 1 m east and rolls it 10°.
el.object3D.position.add(v3(1, 0.4, 0));
const roll = new THREE.Quaternion().setFromAxisAngle(v3(0, 0, 1), 10 * Math.PI / 180);
el.object3D.quaternion.premultiply(roll);
const sphBefore = Array.from(entry.sph.slice(0, 4));
F.tick();
const xf = new THREE.Matrix4().fromArray(entry.xf, 0);
const cenNow = cenAsset.clone().applyMatrix4(xf).add(group.position);
ok(close(cenNow, el.object3D.position), 'the drawn hull\'s box centre follows the body ' + fmt(cenNow));
const pS = new THREE.Vector3(), pQ = new THREE.Quaternion(), sS = new THREE.Vector3();
xf.decompose(pS, pQ, sS);
ok(close(sS, v3(2, 2, 2), 1e-5), 'instance scale survives the round trip ' + fmt(sS));
ok(Math.abs(Math.abs(pQ.dot(roll.clone().multiply(yaw))) - 1) < 1e-6, 'and so does the roll on top of the yaw');
ok(Math.abs(entry.sph[0] - sphBefore[0] - (xf.elements[12] - placed(5).elements[12])) < 1e-4,
   'the cull sphere rides along');
ok(entry._binPos === null, 'the entry is flagged for a repack');
const dry = new THREE.Matrix4().fromArray(entry.xf, 16);
ok(dry.elements.every((v, i) => Math.abs(v - placed(90).elements[i]) < 1e-5), 'the parked instance is untouched');

console.log('teardown');
asset.config.buoyant = false;
F.tick();
ok(appended.length === 0 && !entry._held, 'unticking "Is buoyant" removes the body and releases the instance');

console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
