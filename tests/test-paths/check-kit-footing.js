//check-kit-footing — two kit-road controls: per-node Sink, and stone-or-gap footing.
//
//§1 PathSolve carries each control point's `sink` as an arc profile (params.nodeSinks), linear
//   between nodes and held past the ends; nodeSinkAt is null when no node has one; the profile
//   survives packSolve/unpackSolve, so a build lays the same stones.
//§2 RouteMeshBuilder.footPiecesFor + PathNav.pointSampler: on a stone the footing is the stone
//   asset's tag; in the joint between stones it is the road's paint tag; a model not loaded yet
//   keeps the road's answer (never a guess).
//
//Run: node tests/test-paths/check-kit-footing.js
const H = require('./common.js');
const fs = require('fs'), path = require('path');
const ALand = H.loadPaths();
new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/terrain/PathNav.js'), 'utf8'))(ALand);
const PS = ALand.runtime.terrain.PathSolve, RMB = ALand.runtime.RouteMeshBuilder, PN = ALand.runtime.terrain.PathNav;
let fail = 0;
function check(c, msg){ console.log((c ? '  ok — ' : '  FAIL — ') + msg); if(!c) fail++; }

const flat = () => 10;
const pts = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 40, sink: 0.1 }, { x: 0, y: 0, z: 80, sink: -0.05 }];
const sv = PS.solve({ points: pts, curve: 'line', sampleHeight: flat, params: { widthM: 2, maxGradePct: 8 } });

//--- §1 -----------------------------------------------------------------------------------------
{
  const f = PS.nodeSinkAt(sv);
  check(!!f, '§1 a route with node sinks has a profile');
  check(Math.abs(f(0)) < 1e-6 && Math.abs(f(40) - 0.1) < 1e-3 && Math.abs(f(80) + 0.05) < 1e-3,
        '§1 each node lands its own sink (' + f(0) + ', ' + f(40).toFixed(3) + ', ' + f(80).toFixed(3) + ')');
  check(Math.abs(f(20) - 0.05) < 2e-3 && Math.abs(f(60) - 0.025) < 2e-3, '§1 linear between nodes');
  check(Math.abs(f(-5)) < 1e-6 && Math.abs(f(500) + 0.05) < 1e-6, '§1 held past the ends');
  const plain = PS.solve({ points: pts.map(p => ({ x: p.x, y: 0, z: p.z })), curve: 'line', sampleHeight: flat, params: { widthM: 2 } });
  check(PS.nodeSinkAt(plain) === null, '§1 no node sinks → null (callers skip the per-vertex call)');
  const back = PS.unpackSolve ? PS.unpackSolve(JSON.parse(JSON.stringify(PS.packSolve(sv)))) : null;
  check(back && PS.nodeSinkAt(back) && Math.abs(PS.nodeSinkAt(back)(40) - 0.1) < 1e-3, '§1 the profile survives pack → unpack (a build sinks the same)');
}

//--- §2 -----------------------------------------------------------------------------------------
{
  //A 1 m piece holding one 0.6 × 0.6 m stone in its middle: local x −0.5..0.5, z 0..1.
  const I = { elements: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] };
  const q = (x0, z0, x1, z1) => new Float32Array([x0,0,z0, x1,0,z0, x1,0,z1,  x0,0,z0, x1,0,z1, x0,0,z1]);
  const arr = q(-0.3, 0.2, 0.3, 0.8);
  const ent = { protos: [{ cl: I, geometry: { getAttribute: (n) => n === 'position' ? { array: arr, count: 6, itemSize: 3 } : null, getIndex: () => null } }],
                minX: -0.5, maxX: 0.5, minZ: 0, maxZ: 1 };
  const asset = { scene: {}, config: { scale: 1, surfaceType: 'stone' } };
  asset._routeFootMask = { assetRef: asset, mask: RMB._topMask(ent, 48), scale: 1, tag: 'stone', mov: null };
  const assets = { cob: asset, late: { config: { surfaceType: 'stone' } } };   //'late': no scene yet
  const placements = [];
  for(let s = 0; s < 80; s += 1) placements.push({ assetId: 'cob', s, scaleZ: 1 });
  const pieces = RMB.footPiecesFor({ placements }, (id) => assets[id] || null);
  const smp = PN.pointSampler([{ pathId: 'r', solve: sv, params: sv.params, tag: 'dirt', pieces }]);
  const on = smp(0, 30.5), joint = smp(0, 30.05), side = smp(0.4, 30.5);
  check(on && on.tag === 'stone', '§2 on a stone: the stone\'s tag (' + (on && on.tag) + ')');
  check(joint && joint.tag === 'dirt', '§2 in the joint between stones: the road\'s paint (' + (joint && joint.tag) + ')');
  check(side && side.tag === 'dirt', '§2 beside the stone, still on the road: the paint (' + (side && side.tag) + ')');
  const lateP = RMB.footPiecesFor({ placements: placements.map(p => Object.assign({}, p, { assetId: 'late' })) }, (id) => assets[id] || null);
  const smp2 = PN.pointSampler([{ pathId: 'r', solve: sv, params: sv.params, tag: 'dirt', pieces: lateP }]);
  check(smp2(0, 30.5).tag === 'dirt', '§2 a model not loaded yet keeps the road\'s own answer');
}

if(fail){ console.log('FAIL check-kit-footing: ' + fail); process.exit(1); }
console.log('all checks passed');
