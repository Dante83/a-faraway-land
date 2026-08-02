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
  'src/js/runtime/layers/ObjectScatter.js',
  'src/js/runtime/terrain/ObjectShaping.js',
  'src/js/runtime/objects/ObjectLibrary.js',
  'src/js/runtime/shading/ObjectMaterial.js',
  'src/js/runtime/objects/ObjectInstancer.js'
];

//Enough THREE to let these files LOAD. ObjectMaterial builds its shared uniform bus at module
//scope and ObjectInstancer allocates scratch vectors/matrices there, so the constructors have to
//exist even though nothing here renders. Everything under test is pure arithmetic reached
//through the real exports.
function _vecStub(n){
  return function(x, y, z, w){
    this.x = x || 0; this.y = y || 0; this.z = z || 0; this.w = w || 0;
    this.set = function(){ return this; };
    this.copy = function(){ return this; };
    this.clone = function(){ return this; };
    this.normalize = function(){ return this; };
    void n;
  };
}
const THREE_STUB = {
  Vector2: _vecStub(2), Vector3: _vecStub(3), Vector4: _vecStub(4),
  Matrix4: function(){
    this.elements = new Array(16).fill(0);
    this.clone = function(){ return this; };
    this.multiply = function(){ return this; };
    this.makeRotationFromQuaternion = function(){ return this; };
  },
  Quaternion: function(){
    this.identity = function(){ return this; };
    this.multiply = function(){ return this; };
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
  SRGBColorSpace: 'srgb', NoColorSpace: ''
};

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

module.exports = { ROOT, loadRuntime, rng, conformDY, smoothstepInv, check, near, finish };
