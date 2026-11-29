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
Object.assign(global.THREE, { RedFormat: 1, UnsignedByteType: 2, LinearFilter: 3, ClampToEdgeWrapping: 4 });
const PS = ALand.runtime.terrain.PathSolve, RMB = ALand.runtime.RouteMeshBuilder;
let fail = 0;
function check(c, msg){ console.log((c ? '  ok — ' : '  FAIL — ') + msg); if(!c) fail++; }

const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 100 }], curve: 'line', sampleHeight: () => 10, params: { widthM: 2 } });
const binds = [];
ALand.runtime.TerrainMaterial = { setRoadReliefField: (p) => binds.push(p) };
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

if(fail){ console.log('FAIL check-road-relief: ' + fail); process.exit(1); }
console.log('all checks passed');
