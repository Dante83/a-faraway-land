//common.js — harness for the transform-gizmo checks.
//
//The gizmo lives inside editor/src/bridge/gizmo.js, a browser IIFE that mounts A-Frame — it cannot
//be require()d. But the parts worth pinning are pure arithmetic: the drag-plane construction,
//the plane basis, the signed angle, the snap quantizers, the rotation-axis routing, the
//screen-space sizing, and which handles a given tool+provider is allowed to show.
//
//So rather than re-typing those functions here (which would test a COPY and drift the moment
//someone edits the real one), this harness EXTRACTS the named functions out of the bridge by
//brace-matching and evaluates them against a faithful mini-THREE. The checks therefore run the
//shipping source. If a function is renamed or deleted, extraction throws instead of silently
//passing.
//
//Same shape as the other suites: pure compute, no browser, no DOM.
const fs = require('fs');
const path = require('path');

//Every bridge part, concatenated, so a function can move between parts without breaking this.
const BRIDGE_DIR = path.resolve(__dirname, '../../editor/src/bridge');

//--- faithful mini-THREE ------------------------------------------------------
//Only the pieces the gizmo maths touches, with three.js's real semantics (in particular:
//subVectors/crossVectors write into `this` and return it, and Ray.intersectPlane returns null
//behind the ray). A sloppy stub here would hide exactly the bugs this suite is for.
class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone() { return new Vector3(this.x, this.y, this.z); }
  add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
  sub(v) { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
  subVectors(a, b) { this.x = a.x - b.x; this.y = a.y - b.y; this.z = a.z - b.z; return this; }
  addScaledVector(v, s) { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
  multiplyScalar(s) { this.x *= s; this.y *= s; this.z *= s; return this; }
  negate() { this.x = -this.x; this.y = -this.y; this.z = -this.z; return this; }
  dot(v) { return this.x * v.x + this.y * v.y + this.z * v.z; }
  crossVectors(a, b) {
    const ax = a.x, ay = a.y, az = a.z, bx = b.x, by = b.y, bz = b.z;
    this.x = ay * bz - az * by; this.y = az * bx - ax * bz; this.z = ax * by - ay * bx;
    return this;
  }
  lengthSq() { return this.dot(this); }
  length() { return Math.sqrt(this.lengthSq()); }
  normalize() { const l = this.length() || 1; return this.multiplyScalar(1 / l); }
  distanceTo(v) { return Math.sqrt((this.x - v.x) ** 2 + (this.y - v.y) ** 2 + (this.z - v.z) ** 2); }
  //three's Vector3.applyQuaternion, verbatim in behaviour: v' = q v q*.
  applyQuaternion(q) {
    const { x, y, z } = this, { x: qx, y: qy, z: qz, w: qw } = q;
    const ix = qw * x + qy * z - qz * y, iy = qw * y + qz * x - qx * z;
    const iz = qw * z + qx * y - qy * x, iw = -qx * x - qy * y - qz * z;
    this.x = ix * qw + iw * -qx + iy * -qz - iz * -qy;
    this.y = iy * qw + iw * -qy + iz * -qx - ix * -qz;
    this.z = iz * qw + iw * -qz + ix * -qy - iy * -qx;
    return this;
  }
}

//Just enough Quaternion for the frame checks: build one from an axis+angle.
class Quaternion {
  constructor(x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w; }
  setFromAxisAngle(axis, angle) {
    const h = angle / 2, s = Math.sin(h);
    this.x = axis.x * s; this.y = axis.y * s; this.z = axis.z * s; this.w = Math.cos(h);
    return this;
  }
}

//Matrix4 with just makeBasis + the column reads the ring check needs.
class Matrix4 {
  constructor() { this.elements = new Array(16).fill(0); this.elements[0] = this.elements[5] = this.elements[10] = this.elements[15] = 1; }
  makeBasis(x, y, z) {
    this.elements = [x.x, x.y, x.z, 0, y.x, y.y, y.z, 0, z.x, z.y, z.z, 0, 0, 0, 0, 1];
    return this;
  }
  //Column i as a Vector3 (three stores column-major, so column i starts at 4i).
  col(i) { const e = this.elements; return new Vector3(e[4 * i], e[4 * i + 1], e[4 * i + 2]); }
}

class Plane {
  constructor() { this.normal = new Vector3(0, 1, 0); this.constant = 0; }
  setFromNormalAndCoplanarPoint(n, p) { this.normal.copy(n).normalize(); this.constant = -p.dot(this.normal); return this; }
  distanceToPoint(p) { return this.normal.dot(p) + this.constant; }
}

class Ray {
  constructor(origin = new Vector3(), direction = new Vector3(0, 0, -1)) { this.origin = origin; this.direction = direction; }
  intersectPlane(plane, target) {
    const denom = plane.normal.dot(this.direction);
    if (denom === 0) return plane.distanceToPoint(this.origin) === 0 ? target.copy(this.origin) : null;
    const t = -(this.origin.dot(plane.normal) + plane.constant) / denom;
    return t >= 0 ? target.copy(this.direction).multiplyScalar(t).add(this.origin) : null;
  }
}

const THREE_STUB = { Vector3, Plane, Ray, Matrix4, Quaternion };

//--- extraction ---------------------------------------------------------------
//Pull `function NAME(...){...}` out of `src` by matching braces from the header. String and
//comment contents are skipped so a brace inside either can't unbalance the count.
function extractFunction(src, name) {
  const header = new RegExp('\\n\\s*function\\s+' + name + '\\s*\\(');
  const m = header.exec(src);
  if (!m) throw new Error('gizmo harness: function ' + name + ' not found in editor/src/bridge/');
  const start = m.index + m[0].indexOf('function');
  const i = src.indexOf('{', m.index + m[0].length);
  if (i < 0) throw new Error('gizmo harness: no body for ' + name);
  let depth = 0, j = i, inS = null, inLine = false, inBlock = false;
  for (; j < src.length; j++) {
    const c = src[j], n2 = src[j + 1];
    if (inLine) { if (c === '\n') inLine = false; continue; }
    if (inBlock) { if (c === '*' && n2 === '/') { inBlock = false; j++; } continue; }
    if (inS) { if (c === '\\') { j++; continue; } if (c === inS) inS = null; continue; }
    if (c === '/' && n2 === '/') { inLine = true; j++; continue; }
    if (c === '/' && n2 === '*') { inBlock = true; j++; continue; }
    if (c === '"' || c === "'") { inS = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { j++; break; } }
  }
  if (depth !== 0) throw new Error('gizmo harness: unbalanced braces in ' + name);
  return src.slice(start, j);
}

//Pull `var NAME = ...;` (single-line) declarations.
function extractVarLine(src, name) {
  const re = new RegExp('\\n\\s*var\\s+' + name + '\\s*=[^\\n]*\\n');
  const m = re.exec(src);
  if (!m) throw new Error('gizmo harness: var ' + name + ' not found in editor/src/bridge/');
  return m[0].trim();
}

const FUNCS = [
  '_gzU', '_gzAxisDir', '_gzEyeDir', '_gzAxisPlane', '_gzPlaneThrough', '_gzRayPlane',
  '_gzBasis', '_gzAngleIn', '_gzProject', '_gzRingBasis',
  '_gzSnapCfg', '_gzSnapDelta', '_gzSnapAngle', '_gzApplyRot',
  '_gzVisibleSet', '_tickGizmoScale',
  '_gzMoveIsLocal', '_gzFrameQuat', '_gzRotFrame', '_gzSnapStep'
];
const VARS = ['GZ_UNIT', '_gzEPS', 'GZ_LEN', 'GZ_SCREEN', 'GZ_AXES', '_gzCamV'];

//Build a sandbox holding the real functions plus the minimum ambient state they read.
//`B` and `_objRay` are the two seams into the editor; tests drive them directly. `P` is the
//bridge parts' shared namespace (bridge/core.js) — here it only carries SEL.
function loadGizmo() {
  const src = fs.readdirSync(BRIDGE_DIR).filter((f) => f.endsWith('.js')).sort()
    .map((f) => fs.readFileSync(path.join(BRIDGE_DIR, f), 'utf8')).join('\n');
  const parts = VARS.map((v) => extractVarLine(src, v))
    .concat(FUNCS.map((f) => extractFunction(src, f)));

  const B = { ui: { mode: 'objects', toolId: 'move', toolValues: {} }, snap: { step: 0, offset: 0 }, director: null };
  //_objRay is the editor's NDC->Raycaster helper; the tests set _ray to whatever ray they
  //want the "pointer" to cast, which is how a drag is simulated without a canvas.
  const state = { ray: null };
  const factory = new Function(
    'THREE', 'B', 'state', 'SEL', 'P',
    parts.join('\n\n') +
    '\nfunction _objRay(){ return state.ray ? { ray: state.ray } : null; }' +
    '\nreturn { ' + FUNCS.map((f) => f + ': ' + f).join(', ') + ' };'
  );

  const SEL = {};
  const api = factory(THREE_STUB, B, state, SEL, { SEL });
  return Object.assign(api, { B, state, SEL, THREE: THREE_STUB, Vector3, Plane, Ray, Quaternion });
}

//--- tiny assert --------------------------------------------------------------
let failures = 0, checks = 0;
function ok(cond, label, detail) {
  checks++;
  if (cond) { console.log('  ok   ' + label); return; }
  failures++;
  console.log('  FAIL ' + label + (detail ? '\n         ' + detail : ''));
}
function near(a, b, tol, label) {
  ok(Math.abs(a - b) <= tol, label, 'got ' + a + ', expected ' + b + ' (±' + tol + ')');
}
function done(suite) {
  console.log('\n' + suite + ': ' + (checks - failures) + '/' + checks + ' passed');
  if (failures) process.exit(1);
}

module.exports = { loadGizmo, Vector3, Plane, Ray, Matrix4, Quaternion, ok, near, done };
