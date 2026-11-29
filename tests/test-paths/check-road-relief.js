//check-road-relief — the field that drops the terrain's material relief under kit road pieces.
//
//terrain.vert multiplies material displacement by 1 − field (alandRoadDispKeep) and
//TerrainDirector.getDisplacementAt by 1 − reliefWeightAt, so both read these bytes:
//§1 full weight across the pieces (kit half-width + margin), feathered to 0 just past them;
//§2 nothing under a bridge deck (the ground far below keeps its relief);
//§3 reliefTick binds the field, re-centres only after the camera wanders, and unbinds with no
//   kit roads; reliefWeightAt is 0 outside the window.
//
//Run: node tests/test-paths/check-road-relief.js
const H = require('./common.js');
const ALand = H.loadPaths();
global.THREE.DataTexture = function(data, w, h){ this.image = { data, width: w, height: h }; };
Object.assign(global.THREE, { RedFormat: 1, UnsignedByteType: 2, LinearFilter: 3, ClampToEdgeWrapping: 4, RGBAFormat: 5, FloatType: 6, NearestFilter: 7 });
const PS = ALand.runtime.terrain.PathSolve, RMB = ALand.runtime.RouteMeshBuilder;
let fail = 0;
function check(c, msg){ console.log((c ? '  ok — ' : '  FAIL — ') + msg); if(!c) fail++; }

const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 100 }], curve: 'line', sampleHeight: () => 10, params: { widthM: 2 } });
const binds = [];
const uvBinds = [];
ALand.runtime.TerrainMaterial = { setRoadReliefField: (p) => binds.push(p), setRoadUVField: (p) => uvBinds.push(p) };
const dir = {};
const st = RMB._reliefState(dir);
st.bands = [{ solve: sv, halfW: 1.0, carve: PS.bridgeWeight(sv) }];
st.dirty = true;
RMB.reliefTick(dir, 0, 50);
const w = (x, z) => RMB.reliefWeightAt(dir, x, z);

//§1
check(binds.length === 1 && binds[0] && binds[0].halfWidth === RMB.RELIEF_HALF, '§3 the field is bound to the terrain materials');
check(w(0, 50) > 0.999 && w(1.0, 50) > 0.999, '§1 full weight across the pieces, out to their very edge (centre ' + w(0, 50).toFixed(3) + ', 1.0 m out ' + w(1.0, 50).toFixed(3) + ')');
check(w(1.9, 50) > 0.05 && w(1.9, 50) < 0.95, '§1 feathered just past the pieces (' + w(1.9, 50).toFixed(3) + ' at 1.9 m)');
check(w(3, 50) === 0, '§1 none 3 m out: the land beside the road keeps its relief');

//§2 a deck over the middle third
const svB = Object.assign({}, sv, { spans: [{ s0: 0, s1: 33, state: 'surface' }, { s0: 33, s1: 66, state: 'bridge' }, { s0: 66, s1: sv.length, state: 'surface' }] });
st.bands = [{ solve: svB, halfW: 1.0, carve: PS.bridgeWeight(svB) }]; st.dirty = true;
RMB.reliefTick(dir, 0, 50);
check(w(0, 50) === 0 && w(0, 10) > 0.99 && w(0, 90) > 0.99, '§2 nothing under the deck, full weight on the ground either side');

//§3
const before = binds.length;
RMB.reliefTick(dir, 30, 60);
check(binds.length === before, '§3 a small camera move does not re-rasterize');
RMB.reliefTick(dir, 500, 50);
check(binds.length === before + 1 && w(0, 50) === 0, '§3 a far move re-centres; the road is now outside the window (weight 0)');
st.bands = []; RMB.reliefTick(dir, 0, 50);
check(binds[binds.length - 1] === null && w(0, 10) === 0, '§3 no kit roads → unbound, weight 0');

//§4 texture trails flatten too, and their strip no longer rides over the relief.
{
  check(RMB.flattensRelief({ materialId: 'dirt', surface: 'texture' }), '§4 a painted / strip trail flattens the relief under itself');
  check(RMB.flattensRelief({ kitId: 'k', surface: 'mesh' }), '§4 a kit road flattens');
  check(!RMB.flattensRelief({ materialId: 'dirt', flattenRelief: false }), '§4 …unless set to Keep');
  check(!RMB.flattensRelief({ kitId: 'k', surface: 'texture' }) && !RMB.flattensRelief({}), '§4 a route with no surface does not');
  const mat = { _dispM: 0.4 };
  const kept = RMB.surfaceLiftFor(mat, 0.4, { materialId: 'dirt', flattenRelief: false });
  const flat = RMB.surfaceLiftFor(mat, 0.4, { materialId: 'dirt' });
  check(Math.abs(flat - 0.02) < 1e-9 && kept > 0.2,
        '§4 a flattened trail\'s strip sits 2 cm over the ground (kept: ' + kept.toFixed(3) + ' m), so −8 cm of carve reads as a rut');
  check(Math.abs(RMB.surfaceLiftFor(mat, 0.4) - kept) < 1e-9, '§4 callers that pass no params keep the old lift');
  //A paint-only trail gets a band at its own width through sync's rule (widthM / 2).
  st.bands = [{ solve: sv, halfW: 3 / 2, carve: PS.bridgeWeight(sv) }]; st.dirty = true;
  RMB.reliefTick(dir, 0, 50);
  check(w(1.5, 50) > 0.999 && w(3.5, 50) === 0, '§4 a 3 m trail is flat across its width, relief kept 3.5 m out');
}

//§5 painted trails follow their path: the paint UV field, read back the way terrain.frag reads it
//   (bilinear over four texels, all four the same trail, coordinates within 4 m of each other).
{
  const d5 = { materialLibrary: { materials: [{}, {}, {}], getIndex: (n) => n === 'dirt' ? 2 : undefined } };
  const st5 = RMB._reliefState(d5);
  //A quarter circle of radius 40 m: the hard case for a linear field reconstruction.
  const arc = [];
  for(let a = 0; a <= 90; a += 15) arc.push({ x: 40 * Math.cos(a * Math.PI / 180), y: 0, z: 40 * Math.sin(a * Math.PI / 180) });
  const svA = PS.solve({ points: arc, curve: 'curve', sampleHeight: () => 10, params: { widthM: 2 } });
  function readUV(st, x, z){
    const N = RMB.PAINTUV_N, H = RMB.PAINTUV_HALF, D = st.uvData;
    const px = ((x - st.cx) / (2 * H) + 0.5) * N - 0.5, pz = ((z - st.cz) / (2 * H) + 0.5) * N - 0.5;
    const i = Math.floor(px), j = Math.floor(pz), fx = px - i, fz = pz - j;
    const T = (a, b) => [D[(b * N + a) * 4], D[(b * N + a) * 4 + 1], D[(b * N + a) * 4 + 2], D[(b * N + a) * 4 + 3]];
    const t00 = T(i, j), t10 = T(i + 1, j), t01 = T(i, j + 1), t11 = T(i + 1, j + 1);
    if(!t00[3] || t10[3] !== t00[3] || t01[3] !== t00[3] || t11[3] !== t00[3]) return null;
    const m = (k) => (t00[k] * (1 - fx) + t10[k] * fx) * (1 - fz) + (t01[k] * (1 - fx) + t11[k] * fx) * fz;
    const wOf = (t) => Math.floor((t[2] + 4) / 8) * 0.01;          //terrain.frag alandRuWeight
    const w = (wOf(t00) * (1 - fx) + wOf(t10) * fx) * (1 - fz) + (wOf(t01) * (1 - fx) + wOf(t11) * fx) * fz;
    return { u: m(0), v: m(1), th: t00[2] - 8 * Math.floor((t00[2] + 4) / 8), code: t00[3], w };
  }
  function exact(x, z){        //true (across, along) off the densified centreline
    let best = null;
    for(let k = 0; k < svA.n - 1; k++){
      const ax = svA.x[k], az = svA.z[k], dx = svA.x[k + 1] - ax, dz = svA.z[k + 1] - az, L2 = dx * dx + dz * dz, L = Math.sqrt(L2);
      let t = ((x - ax) * dx + (z - az) * dz) / L2; t = Math.max(0, Math.min(1, t));
      const qx = x - ax - dx * t, qz = z - az - dz * t, d = Math.hypot(qx, qz);
      if(!best || d < best.d) best = { d, lat: qx * (dz / L) + qz * (-dx / L), s: svA.s[k] + t * L };
    }
    return best;
  }
  const run = (rot) => {
    st5.paintSrc = [{ solve: svA, params: { materialId: 'dirt', widthM: 2, blendM: 1, uvRot: rot } }];
    st5.bands = []; st5.dirty = true; st5.cx = NaN;
    RMB._paintResolve(st5, d5);               //what sync does
    RMB.reliefTick(d5, 0, 0);
  };
  //resolve + rasterize at uvRot 0
  run(0);
  check(uvBinds.length && uvBinds[uvBinds.length - 1] && uvBinds[uvBinds.length - 1].halfWidth === RMB.PAINTUV_HALF, '§5 the paint UV field binds');
  let worst = 0, n = 0, codeOk = true;
  for(let a = 10; a <= 80; a += 2.3){
    for(const r of [39.2, 40, 41.3]){
      const x = r * Math.cos(a * Math.PI / 180), z = r * Math.sin(a * Math.PI / 180);
      const got = readUV(st5, x, z), want = exact(x, z);
      if(!got){ worst = Infinity; continue; }
      if(got.code !== 3) codeOk = false;
      worst = Math.max(worst, Math.abs(got.u - want.lat), Math.abs(got.v - want.s)); n++;
    }
  }
  //A few cm is the bilinear's slow drift over 1 m texels on a tight bend — the texture sits a few
  //cm off where an exact projection would put it, smoothly. What would SHOW is a jump; see below.
  check(n > 50 && worst < 0.05, '§5 on a 40 m-radius bend the field reads back the true (across, along) to ' + (worst * 100).toFixed(2) + ' cm (' + n + ' points)');
  //No seams: walk along and across the trail in 10 cm steps; path coordinates must move by about
  //that much each step (a jump at a texel or segment boundary is a visible line in the texture).
  let jump = 0, prev = null;
  for(let a = 10; a <= 80; a += 0.15){
    const x = 40.4 * Math.cos(a * Math.PI / 180), z = 40.4 * Math.sin(a * Math.PI / 180);
    const g = readUV(st5, x, z);
    if(g && prev) jump = Math.max(jump, Math.abs(Math.hypot(g.u - prev.u, g.v - prev.v) - Math.hypot(x - prev.x, z - prev.z)));
    prev = g ? { u: g.u, v: g.v, x, z } : null;
  }
  check(jump < 0.01, '§5 no seams walking the bend: each ~10 cm step moves the path coordinates by its own length to ' + (jump * 1000).toFixed(1) + ' mm');
  check(codeOk, '§5 …tagged with the trail\'s material (index 2 → code 3), not mirrored');
  const p0 = readUV(st5, 40, 0.5);
  run(180);
  const p1 = readUV(st5, 40, 0.5);
  check(p1 && Math.abs(p1.u + p0.u) < 1e-4 && Math.abs(p1.v + p0.v) < 1e-4 && p1.code === 3, '§5 Tex Rotate 180 turns the pattern round (u, v) → (−u, −v)');
  run(90);
  const p2 = readUV(st5, 40, 0.5);
  check(p2 && Math.abs(p2.u - p0.v) < 1e-4 && Math.abs(p2.v - p0.u) < 1e-4 && p2.code === -3, '§5 Tex Rotate 90 swaps the axes, as the strip does, and marks the frame mirrored');
  check(readUV(st5, 0, 0) === null, '§5 off the trail: no paint coordinates (world X/Z stays)');
  run(0);
  const gentle = readUV(st5, 39 * Math.cos(0.7), 39 * Math.sin(0.7));
  check(gentle && gentle.w > 0.99 && Math.abs(Math.hypot(Math.cos(gentle.th), Math.sin(gentle.th)) - 1) < 1e-6,
        '§6 a 40 m-radius bend barely stretches the texture: it follows fully (w ' + (gentle && gentle.w.toFixed(2)) + ')');
  //A hairpin of radius 3 m: across a 2 m trail + 1 m blend the inside squeezes by half.
  const pin = [];
  for(let a = -90; a <= 90; a += 10) pin.push({ x: 3 * Math.cos(a * Math.PI / 180), y: 0, z: 3 * Math.sin(a * Math.PI / 180) });
  const svP = PS.solve({ points: [{ x: -30, y: 0, z: -3 }, { x: -10, y: 0, z: -3 }].concat(pin).concat([{ x: -10, y: 0, z: 3 }, { x: -30, y: 0, z: 3 }]),
                        curve: 'curve', sampleHeight: () => 10, params: { widthM: 2 } });
  st5.paintSrc = [{ solve: svP, params: { materialId: 'dirt', widthM: 2, blendM: 1 } }];
  RMB._paintResolve(st5, d5); st5.dirty = true; RMB.reliefTick(d5, 0, 0);
  const inside = readUV(st5, 1.6, 0), outside = readUV(st5, 3.9, 0), straight = readUV(st5, -20, -3.4);
  check(inside && inside.w < 0.15, '§6 the inside of a 3 m hairpin fades back to world tiling (w ' + (inside && inside.w.toFixed(2)) + ')');
  check(outside && outside.w > 0.2 && outside.w < 0.95, '§6 its outside 0.9 m out, stretched ~30%, is part-way faded (w ' + (outside && outside.w.toFixed(2)) + ')');
  check(straight && straight.w > 0.99, '§6 the straight approach follows fully (w ' + (straight && straight.w.toFixed(2)) + ')');
  //A trail whose material is not in the library yet waits, then appears once it loads.
  const d6 = { materialLibrary: { materials: [{}], getIndex: () => undefined } };
  const st6 = RMB._reliefState(d6); st6.bands = [];
  st6.paintSrc = [{ solve: svA, params: { materialId: 'dirt', widthM: 2 } }];
  RMB._paintResolve(st6, d6); st6.dirty = true;
  RMB.reliefTick(d6, 0, 0);
  const before6 = !!st6.uvBound;
  d6.materialLibrary = { materials: [{}, {}, {}], getIndex: (n) => n === 'dirt' ? 2 : undefined };
  RMB.reliefTick(d6, 0, 0);
  check(!before6 && st6.uvBound, '§5 a trail drawn before its material loaded starts following its path once it does');
}

if(fail){ console.log('FAIL check-road-relief: ' + fail); process.exit(1); }
console.log('all checks passed');
