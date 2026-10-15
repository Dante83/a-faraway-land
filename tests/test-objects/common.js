//common.js — shared harness for the object-authoring checks.
//
//Everything here is pure compute: the scatter packing kernel, the ground-shaping rasterizer, and
//a CPU mirror of the conform vertex shader. All three are deliberately free of THREE and the DOM
//so they can be driven from Node, which is the only way to pin behaviour that otherwise only
//exists as pixels (a shader) or as a hand-feel (a brush).
//
//Same shape as the other suites: load the ES5 runtime files into a bare ALand namespace with a
//stubbed THREE, then exercise the real exports.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const FILES = [
  //Core first: tile-math is what getHeightAt walks on every object drop, and check-tile-math
  //pins the allocation-free forms against the allocating ones.
  'src/js/core/tile-math.js',
  'src/js/runtime/layers/ObjectScatter.js',
  'src/js/runtime/terrain/ObjectShaping.js',
  'src/js/runtime/objects/ObjectLibrary.js',
  'src/js/runtime/shading/ObjectMaterial.js',
  'src/js/runtime/objects/ObjectInstancer.js',
  'src/js/runtime/objects/ObjectColliders.js',
  //After the instancer: ObjectScene's load ordering calls ObjectInstancer.coverage.
  'src/js/runtime/objects/ObjectScene.js'
];

//Enough THREE to let these files LOAD. ObjectMaterial builds its shared uniform bus at module
//scope and ObjectInstancer allocates scratch vectors/matrices there, so the constructors have to
//exist even though nothing here renders. Everything under test is pure arithmetic reached
//through the real exports.
//`set` and `copy` MOVE REAL NUMBERS. They used to be no-ops, which was fine while nothing read
//them back — but the ground drop composes a position out of a terrain sample and check-ground-drop
//asserts on the Y that comes out the other end, and a no-op `set` would have made every instance
//land at zero, i.e. would have PASSED the very bug that test exists to catch.
function _vecStub(n){
  return function(x, y, z, w){
    this.x = x || 0; this.y = y || 0; this.z = z || 0; this.w = w || 0;
    this.set = function(a, b, c, d){
      this.x = a || 0; this.y = b || 0; this.z = c || 0; if(d !== undefined) this.w = d;
      return this;
    };
    this.copy = function(v){ this.x = v.x; this.y = v.y; this.z = v.z; this.w = v.w; return this; };
    this.clone = function(){ return this; };
    this.normalize = function(){ return this; };
    void n;
  };
}
const THREE_STUB = {
  Vector2: _vecStub(2), Vector3: _vecStub(3), Vector4: _vecStub(4),
  //Real enough to be exercised: check-bin-pack drives the actual _rebin, which moves cached
  //matrices out of a Float32Array and into instance buffers, so from/toArray have to move real
  //numbers. multiplyMatrices is NOT real matrix maths — the bin's invariants are about WHICH
  //slot each instance lands in, not what the product is — but it must carry the left operand
  //through, because that is what identifies the instance in the output.
  Matrix4: function(){
    this.elements = new Array(16).fill(0);
    this.clone = function(){ return this; };
    this.multiply = function(){ return this; };
    this.makeRotationFromQuaternion = function(){ return this; };
    this.fromArray = function(a, o){
      o = o || 0;
      for(var i = 0; i < 16; i++) this.elements[i] = a[o + i];
      return this;
    };
    this.toArray = function(a, o){
      o = o || 0;
      for(var i = 0; i < 16; i++) a[o + i] = this.elements[i];
      return a;
    };
    this.multiplyMatrices = function(a){
      for(var i = 0; i < 16; i++) this.elements[i] = a.elements[i];
      return this;
    };
    //Translation and scale for real; rotation is dropped. The readers under test — the drop
    //height, the bounding sphere's baseY, the drop audit's read-back — all go through elements
    //12..14 and the diagonal, and none of them care which way the tree is facing.
    this.compose = function(p, q, s){
      var e = this.elements;
      for(var i = 0; i < 16; i++) e[i] = 0;
      e[0] = s.x; e[5] = s.y; e[10] = s.z; e[15] = 1;
      e[12] = p.x; e[13] = p.y; e[14] = p.z;
      return this;
    };
  },
  Quaternion: function(){
    this.identity = function(){ return this; };
    this.multiply = function(){ return this; };
    this.copy = function(){ return this; };
    this.clone = function(){ return this; };
    this.setFromAxisAngle = function(){ return this; };
    this.setFromUnitVectors = function(){ return this; };
    this.setFromEuler = function(){ return this; };
  },
  Euler: function(){ this.set = function(){ return this; }; },
  Box3: function(){
    this.isEmpty = function(){ return true; };
    this.setFromObject = function(){ return this; };
    this.getSize = function(v){ return v; };
  },
  DoubleSide: 2, FrontSide: 0, RGBADepthPacking: 3201,
  //Colour spaces are plain string constants in three — the map-assignment pass reads them to
  //tag an albedo as sRGB and everything else as linear, so the real values belong here.
  SRGBColorSpace: 'srgb', NoColorSpace: '',

  //--- scene-graph stubs, for explodeMultiMaterial ------------------------------------------
  //These four are REAL enough to be exercised, not just to load: the explode pass builds
  //geometry views and sibling meshes and re-parents them, and the whole point of the test is
  //that the resulting tree and its index slices are correct. So `add` really links parent and
  //child, `traverse` really walks, and BufferGeometry really holds an attribute table.
  BufferAttribute: function(array, itemSize){
    this.array = array; this.itemSize = itemSize;
    this.count = array.length / itemSize;
  },
  BufferGeometry: function(){
    this.attributes = {}; this.index = null; this.groups = [];
    this.morphAttributes = null; this.morphTargetsRelative = false;
    this.boundingBox = null; this.boundingSphere = null;
    this.setAttribute = function(n, a){ this.attributes[n] = a; return this; };
    this.setIndex = function(a){ this.index = a; return this; };
  },
  Object3D: _obj3dStub(),
  Mesh: _meshStub(),
  Group: _obj3dStub()
};

//The minimum Object3D that can hold a tree and be walked. `_vecStub` is not enough for the
//explode pass, which copies a mesh's local transform onto its new siblings.
function _obj3dStub(){
  return function(){
    this.children = []; this.parent = null; this.userData = {};
    this.name = ''; this.visible = true;
    this.position = new THREE_STUB.Vector3();
    this.quaternion = new THREE_STUB.Quaternion();
    this.scale = new THREE_STUB.Vector3();
    this.add = function(o){ if(o.parent) o.parent.remove(o); o.parent = this; this.children.push(o); return this; };
    this.remove = function(o){
      var i = this.children.indexOf(o);
      if(i >= 0){ this.children.splice(i, 1); o.parent = null; }
      return this;
    };
    this.traverse = function(fn){
      fn(this);
      //Snapshot: the explode pass adds siblings while a caller may still be walking.
      var kids = this.children.slice();
      for(var i = 0; i < kids.length; i++) kids[i].traverse(fn);
    };
  };
}

function _meshStub(){
  var Base = _obj3dStub();
  return function(geometry, material){
    Base.call(this);
    this.isMesh = true;
    this.geometry = geometry || null;
    this.material = material || null;
    this.castShadow = false; this.receiveShadow = false;
  };
}

function loadRuntime(){
  const ALand = { VERSION: '0.1.0' };
  for(const f of FILES){
    const src = fs.readFileSync(path.resolve(ROOT, f), 'utf8');
    new Function('ALand', 'THREE', src)(ALand, THREE_STUB);
  }
  return ALand;
}

//A deterministic RNG so a packing test is reproducible. Mulberry32 — cheap, decent, and its
//sequence does not matter as long as it is the same one every run.
function rng(seed){
  let a = seed >>> 0;
  return function(){
    a += 0x6D2B79F5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

//The CPU mirror of ObjectMaterial's alandConformDY — the SAME arithmetic the GLSL does, so a
//check here is a check on the shader. Keep the two in step: if one changes, the other must.
//
//  conform = { H:[h00,h10,h01,h11], on, spanM, blendM, baseOffsetM }
//  originY/originXZ = the instance matrix's translation (its origin in world space)
function conformDY(conform, vx, vy, vz, originX, originY, originZ){
  if(!conform.on) return 0;
  const baseY = originY + conform.baseOffsetM;
  const blend = smoothstepInv(vy - baseY, conform.blendM);
  if(blend <= 0) return 0;
  const tx = clamp01((vx - originX) / conform.spanM + 0.5);
  const tz = clamp01((vz - originZ) / conform.spanM + 0.5);
  const H = conform.H;
  const h = lerp(lerp(H[0], H[1], tx), lerp(H[2], H[3], tx), tz);
  return h * blend;
}

function clamp01(v){ return v < 0 ? 0 : (v > 1 ? 1 : v); }
function lerp(a, b, t){ return a + (b - a) * t; }
//1 at the base, 0 by blendM, with the same smoothstep GLSL applies.
function smoothstepInv(above, blendM){
  const e = Math.max(blendM, 1e-4);
  const t = clamp01(above / e);
  return 1 - (t * t * (3 - 2 * t));
}

let failures = 0;
function check(ok, msg){
  console.log((ok ? '[ ok ] ' : '[FAIL] ') + msg);
  if(!ok) failures++;
}
function near(a, b, eps){ return Math.abs(a - b) <= (eps == null ? 1e-6 : eps); }
function finish(){
  if(failures){ console.log(`\n${failures} check(s) FAILED`); process.exit(1); }
  console.log('\nall checks passed');
}

//THREE is exported so a check can build fixtures with the SAME constructors the runtime was
//loaded against — a scene assembled from a different stub would not be the tree the code walks.
module.exports = { ROOT, loadRuntime, rng, conformDY, smoothstepInv, check, near, finish,
                   THREE: THREE_STUB };
