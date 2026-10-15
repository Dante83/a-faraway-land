//check-water-mask — ObjectWaterMask's cap, built against the REAL three.js (2026-10-14).
//
//The cap is the hull's waterline outline laid flat at the keel, in the instancer's frame, so that
//a child of a-water's buoyant body with the body→instance hop sits exactly under the boat. This
//builds a box boat as a real THREE scene, asks for the cap, and checks where it lands — and that
//the mesh mode flattens a hand-made mask part onto its lowest point and keeps it out of the hull.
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
for(const f of ['src/js/core/buoyancy.js', 'src/js/core/hull-section.js', 'src/js/runtime/objects/ObjectWaterMask.js'])
  new Function('ALand', 'THREE', fs.readFileSync(path.join(ROOT, f), 'utf8'))(ALand, THREE);
const OWM = ALand.runtime.ObjectWaterMask;

//A 2 × 1.5 × 6 m open box boat (no deck), keel at y = 0, plus a hand-made mask part.
function boat(){
  const scene = new THREE.Group();
  const hullGeo = new THREE.BoxGeometry(2, 1.5, 6).translate(0, 0.75, 0);
  const hullMesh = new THREE.Mesh(hullGeo); hullMesh.name = 'hull';
  scene.add(hullMesh);
  const well = new THREE.Mesh(new THREE.BoxGeometry(1, 0.5, 2).translate(0, 1, 1)); well.name = 'well-mask';
  scene.add(well);
  return scene;
}
const sizeOf = (s) => { const b = new THREE.Box3().setFromObject(s), v = new THREE.Vector3(); b.getSize(v); return { x: v.x, y: v.y, z: v.z }; };

//--- 1. auto: the waterline outline, inset, at the keel ---------------------------------------
{
  const scene = boat();
  //Pine (0.5 kg/L) floats ~49% under: the waterline is ~0.73 m up a 1.5 m box.
  const asset = { scene, size: sizeOf(scene),
                  config: { buoyant: true, buoyancy: { density: 0.5, size: [2, 1.5, 6], offset: [0, 0, 0], mask: { mode: 'auto', marginM: 0.25 } } } };
  const cap = OWM.capFor(asset);
  check(!!cap && !!cap.geometry, 'an Auto mask builds a cap');
  const pos = cap.geometry.attributes.position.array;
  let minY = Infinity, maxY = -Infinity, maxX = -Infinity, maxZ = -Infinity;
  for(let i = 0; i < pos.length; i += 3){
    minY = Math.min(minY, pos[i + 1]); maxY = Math.max(maxY, pos[i + 1]);
    maxX = Math.max(maxX, pos[i]); maxZ = Math.max(maxZ, pos[i + 2]);
  }
  check(near(minY, maxY) && minY < 0.01, `the cap is flat, at the keel (y ${minY.toFixed(4)})`);
  check(near(maxX, 0.75, 1e-4) && near(maxZ, 2.75, 1e-4), `and 0.25 m inside the hull skin (x ±${maxX.toFixed(3)}, z ±${maxZ.toFixed(3)})`);
  const f = 0.5 / 1.025;
  check(near(cap.waterY, 1.5 * f, 1e-4), `the cut is at the resting waterline (${cap.waterY.toFixed(3)} m)`);
  check(OWM.capFor(asset) === cap, 'the cap is cached until the config changes');

  //Attach to a "body": the child matrix is the body→instance hop, the mesh is on layer 30 only.
  const el = { object3D: new THREE.Group() };
  const local = new THREE.Matrix4().makeTranslation(0, -0.4, 0);
  const body = { el, local };
  const m = OWM.attach(asset, body);
  check(!!m && el.object3D.children[0] === m && body.mask === m, 'attach hangs the cap on the body');
  const layer30 = new THREE.Layers(); layer30.set(30);
  const layer0 = new THREE.Layers();
  check(m.layers.test(layer30) && !m.layers.test(layer0), 'on layer 30 alone: a-water sees it, no camera draws it');
  check(m.matrix.equals(local) && m.matrixAutoUpdate === false, 'placed by the body→instance hop, so it rides the hull');
}

//--- 2. mesh: a hand-made part, flattened to its lowest point ---------------------------------
{
  const scene = boat();
  const asset = { scene, size: sizeOf(scene),
                  config: { buoyant: true, buoyancy: { density: 0.5, mask: { mode: 'mesh', node: 'well-mask' } } } };
  const cap = OWM.capFor(asset);
  const pos = cap.geometry.attributes.position.array;
  let ys = new Set(), maxX = -Infinity;
  for(let i = 0; i < pos.length; i += 3){ ys.add(pos[i + 1].toFixed(5)); maxX = Math.max(maxX, pos[i]); }
  check(ys.size === 1 && near(+[...ys][0], 0.75, 1e-5), 'the mask part is squashed flat onto its own bottom (0.75 m)');
  check(near(maxX, 0.5, 1e-5), 'and keeps its own footprint');
  check(OWM.maskNodeOf(asset.config) === 'well-mask', 'the instancer is told not to draw that part');
  check(OWM.capFor({ scene, size: asset.size, config: { buoyant: true, buoyancy: { mask: { mode: 'auto' } } } }).capY < 0.01,
        'and Auto on the same model cuts the hull only, not the mask part');
}

//--- 3. off ------------------------------------------------------------------------------------
{
  const scene = boat();
  check(OWM.capFor({ scene, size: sizeOf(scene), config: { buoyant: true } }) === null, 'no mask unless asked for');
  check(OWM.capFor({ scene, size: sizeOf(scene), config: { buoyant: false, buoyancy: { mask: { mode: 'auto' } } } }) === null,
        'and none on an object that does not float');
}

console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
process.exit(fails ? 1 : 0);
