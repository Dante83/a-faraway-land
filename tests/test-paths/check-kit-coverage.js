//check-kit-coverage — RouteMeshBuilder's plan-view coverage, which decides whether a kit earns a
//ballast trough (editor layer-bridge/routes.js _routeTrough, troughMode 'auto').
//
//A trough under a slab that hides it is right; under paving stones laid with gaps the pit shows
//through every gap and the stones look like they hover. So: a solid slab reads ~1, stones with
//gaps read well under the 0.9 gate, and a box's walls add nothing (a box reads as its top).
//
//Run: node tests/test-paths/check-kit-coverage.js
const H = require('./common.js');
const RMB = H.loadMeshBuilder();
let fail = 0;
function check(c, msg){ console.log((c ? '  ok — ' : '  FAIL — ') + msg); if(!c) fail++; }

const I = { elements: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] };
function geo(tris){            //tris: [[x,y,z]×3, …] → non-indexed geometry
  const a = new Float32Array(tris.length * 9);
  tris.forEach((t, i) => t.forEach((v, j) => { a[i * 9 + j * 3] = v[0]; a[i * 9 + j * 3 + 1] = v[1]; a[i * 9 + j * 3 + 2] = v[2]; }));
  return { getAttribute: (n) => n === 'position' ? { array: a, count: tris.length * 3, itemSize: 3 } : null, getIndex: () => null };
}
function quad(x0, z0, x1, z1, y){ return [[[x0,y,z0],[x1,y,z0],[x1,y,z1]], [[x0,y,z0],[x1,y,z1],[x0,y,z1]]]; }
const entry = (tris, ext) => Object.assign({ protos: [{ geometry: geo(tris), cl: I }] }, ext);
const EXT = { minX: -1, maxX: 1, minZ: 0, maxZ: 2 };

const slab = RMB._topCoverage(entry(quad(-1, 0, 1, 2, 0.05), EXT), 48);
check(slab > 0.97, 'a solid 2×2 m slab covers its whole plan (' + slab.toFixed(3) + ')');

//Four 0.8 m stones in a 2 m square, 0.2 m joints round each: 64% of the plan.
let stones = [];
for(const [x, z] of [[-0.9, 0.1], [0.1, 0.1], [-0.9, 1.1], [0.1, 1.1]]) stones = stones.concat(quad(x, z, x + 0.8, z + 0.8, 0.05));
const st = RMB._topCoverage(entry(stones, EXT), 48);
check(st > 0.55 && st < 0.75, 'four stones with 20 cm joints cover about 64% (' + st.toFixed(3) + ')');
check(st < 0.9, '…under the 0.9 solid gate, so Auto lays them with no trough');

//A box: top + four walls. The walls project edge-on and must not count.
const walls = [
  [[-1,0,0],[1,0,0],[1,0.1,0]], [[-1,0,0],[1,0.1,0],[-1,0.1,0]],
  [[-1,0,2],[1,0,2],[1,0.1,2]], [[-1,0,0],[-1,0,2],[-1,0.1,2]]
];
const half = RMB._topCoverage(entry(quad(-1, 0, 0, 2, 0.1).concat(walls), EXT), 48);
check(half > 0.45 && half < 0.56, 'a half-width top with walls reads as its top, ~50% (' + half.toFixed(3) + ')');

check(RMB._topCoverage({ protos: [], minX: 0, maxX: 0, minZ: 0, maxZ: 0 }, 48) === null, 'an empty / zero-extent piece is unmeasured (null), not 0');
check(RMB.topCoverageFor({}) === null, 'a model that has not loaded is unmeasured (null) — Auto keeps the trough until it is');

if(fail){ console.log('FAIL check-kit-coverage: ' + fail); process.exit(1); }
console.log('all checks passed');
