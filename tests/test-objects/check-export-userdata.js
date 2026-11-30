//check-export-userdata — private runtime state must never reach a GLB, and the live scene
//must survive the export unchanged.
//
//WHY THIS EXISTS. GLTFExporter writes userData into each node's/material's `extras`, and
//GLTFLoader reads it back with `Object.assign(material.userData, extras)`. So anything the
//runtime parks on userData becomes PERMANENT the moment an asset is re-exported — which
//happens to every asset configured through the Materials tab.
//
//It bit for real: ObjectMaterial.adopt() guarded on `userData._alandAdopted`, so a re-exported
//asset came back off disk claiming it had already been patched and was skipped forever — no
//world-position varying, no fog repair, no probe irradiance, no horizon shadow. One object in
//the world shaded unlike every other and nothing errored anywhere.
//
//The contract, which is the thing under test:
//  1. a LEADING UNDERSCORE means private-to-this-session and must not be written;
//  2. `alandMatKey` (no underscore) is a deliberate stamp and MUST survive — the Materials tab
//     keys its per-slot maps off it, so stripping it would silently drop every hand-assigned map;
//  3. the strip runs against the LIVE scene, so restore() must put it back EXACTLY, on every
//     exit path, exactly once.
//
//Tests the real source text of editor/src/save.js rather than a copy — a re-implementation here
//would pass while the shipped function rotted.
//
//Run: node tests/test-objects/check-export-userdata.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const SRC = path.join(ROOT, 'editor/src/save.js');

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }

//--- lift the function out of the real file by brace matching ------------------------
const src = fs.readFileSync(SRC, 'utf8');
const start = src.indexOf('function _stripPrivateUserData(');
ok(start !== -1, 'save.js still defines _stripPrivateUserData (renamed? update this check)');
if(start === -1){ console.log(`${pass} passed, ${fail} failed`); process.exit(1); }

let i = src.indexOf('{', start), depth = 0, end = -1;
for(; i < src.length; i++){
  if(src[i] === '{') depth++;
  else if(src[i] === '}'){ depth--; if(depth === 0){ end = i + 1; break; } }
}
const _stripPrivateUserData = new Function(src.slice(start, end) + '; return _stripPrivateUserData;')();

//--- a scene stub: only .traverse and .material are touched --------------------------
function mat(userData, name){ return {name: name || 'm', userData: userData}; }
function scene(nodes){
  return { traverse: function(fn){ nodes.forEach(fn); } };
}

//--- 1 — private keys stripped, public stamp survives --------------------------------
const m1 = mat({
  alandMatKey: '__DEFAULT',          //MUST survive
  _alandAdopted: true,               //must not
  _alandShader: {vertexShader: 'x'}, //must not
  authorNote: 'keep me'              //unrelated, must survive
});
const n1 = {userData: {_alandFoo: 1, keepMe: 2}, material: m1};
let restore = _stripPrivateUserData(scene([n1]));

ok(!('_alandAdopted' in m1.userData), 'material _alandAdopted stripped for export');
ok(!('_alandShader'  in m1.userData), 'material _alandShader stripped for export');
ok(m1.userData.alandMatKey === '__DEFAULT',
   'alandMatKey SURVIVES — the Materials tab keys its per-slot maps off it');
ok(m1.userData.authorNote === 'keep me', 'unrelated userData untouched');
ok(!('_alandFoo' in n1.userData), 'node-level private key stripped too');
ok(n1.userData.keepMe === 2, 'unrelated node userData untouched');

//--- 2 — the live scene comes back EXACTLY ------------------------------------------
restore();
ok(m1.userData._alandAdopted === true, 'restore puts _alandAdopted back on the live material');
ok(m1.userData._alandShader && m1.userData._alandShader.vertexShader === 'x',
   'restore puts the live _alandShader handle back (addUniform still needs it)');
ok(n1.userData._alandFoo === 1, 'restore puts node keys back');
ok(m1.userData.alandMatKey === '__DEFAULT' && m1.userData.authorNote === 'keep me',
   'restore did not disturb the keys it never took');

//--- 3 — idempotent: three exporter exits, exactly one restore -----------------------
m1.userData._alandAdopted = 'MUTATED-AFTER-RESTORE';
restore();   //success path already ran; error path must not clobber
ok(m1.userData._alandAdopted === 'MUTATED-AFTER-RESTORE',
   'restore is idempotent — a second call cannot re-apply the stale snapshot');

//--- 4 — array materials, and nodes with nothing to strip ----------------------------
const a1 = mat({_alandAdopted: true, alandMatKey: 'A'}, 'a');
const a2 = mat({_alandShader: {}, alandMatKey: 'B'}, 'b');
const bare = {};                                   //no userData, no material
const noMat = {userData: {plain: 1}};
const arrNode = {userData: {}, material: [a1, a2]};
let threw = null;
try {
  const r2 = _stripPrivateUserData(scene([bare, noMat, arrNode]));
  ok(!('_alandAdopted' in a1.userData) && !('_alandShader' in a2.userData),
     'every material in a material ARRAY is stripped');
  ok(a1.userData.alandMatKey === 'A' && a2.userData.alandMatKey === 'B',
     'array materials keep their public stamps');
  r2();
  ok(a1.userData._alandAdopted === true && a2.userData._alandShader,
     'array materials restore');
} catch(e){ threw = e; }
ok(!threw, 'a node with no userData and a node with no material do not throw' +
           (threw ? ' (' + threw.message + ')' : ''));

//--- 5 — the export path actually calls it, on all three exits -----------------------
const body = src.slice(src.indexOf('function _sceneToGLBRaw('),
                       src.indexOf('function _sceneToGLBRaw(') + 1800);
ok(/var restore = _stripPrivateUserData\(scene\)/.test(body),
   '_sceneToGLB strips before handing the scene to GLTFExporter');
ok((body.match(/restore\(\)/g) || []).length >= 3,
   'restore() is called on all three exits (success, error callback, throw)');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
