//check-junction-memory — a junction must not REMEMBER a wrong height (2026-12-01).
//
//The agreement used to average each arm's `y`: the roadbed AFTER the previous round's anchor had
//already dragged it to the agreed height. So once a junction agreed on a wrong height it agreed
//with itself for ever. On sunken-shores the first solve of a session lands in the boot window
//(tiles still showing their stream-in composition, tens of metres off); j657_509 then held
//15.92 m over 5.33 m of ground with every arm's own bed on the ground, dragging a spur up a 108%
//grade, and each re-carve built ten-metre walls to it.
//
//What must hold: whatever anchors the arms were solved with, the junction proposes from their
//OWN roadbeds (y0), so a bad round is forgotten as soon as the ground is right.
const { loadSolver, loadJunction, flat, assert } = require('./common');
const PS = loadSolver();
const PJ = loadJunction();
const GROUND = 5;
const ground = flat(GROUND);

function sAt(sv, x, z){
  let b = 0, bd = Infinity;
  for(let i = 0; i < sv.n; i++){ const d = (sv.x[i] - x) ** 2 + (sv.z[i] - z) ** 2; if(d < bd){ bd = d; b = i; } }
  return sv.s[b];
}
function mk(pathId, pts, joins, anchors){
  const solve = PS.solve({ points: pts, curve: 'line', sampleHeight: ground, anchors: anchors || null,
                           params: { widthM: 1, featherM: 1, maxGradePct: 21 } });
  return { pathId, solve, params: { widthM: 1, maxGradePct: 21 }, points: pts, joins: joins || null };
}
const trunkPts = [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 150 }, { x: 100, y: 0, z: 250 }];
const spurPts = [{ x: 130, y: 0, z: 150 }, { x: 115, y: 0, z: 150 }, { x: 100, y: 0, z: 150 }];

//Round 0 on true ground: the honest answer.
const t0 = mk('trunk', trunkPts);
const atS = sAt(t0.solve, 100, 150);
const s0 = mk('spur', spurPts, [{ node: 2, toPath: 'trunk', atS }]);
const j0 = PJ.build([t0, s0]);
assert(j0.length === 1, 'one junction');
const honest = j0[0].y;
assert(Math.abs(honest - GROUND) < 0.5, `on flat ground the junction sits on it (${honest.toFixed(2)} m)`);

//A BAD round: every arm solved with an anchor ten metres up (what the boot window produced).
const bad = (id, sv) => PJ.anchorsFor(id, j0).map(a => ({ ...a, y: GROUND + 10.6 }));
const t1 = mk('trunk', trunkPts, null, bad('trunk'));
const s1 = mk('spur', spurPts, [{ node: 2, toPath: 'trunk', atS }], bad('spur'));
const armY = Math.max(...PJ.build([t1, s1])[0].arms.map(a => a.y));
assert(armY > GROUND + 8, `control: the arms really were dragged up by the bad anchor (arm bed ${armY.toFixed(2)} m), so this test can fail`);

//The next build must come back to the ground, not re-agree on the anchored beds.
const j1 = PJ.build([t1, s1])[0];
assert(Math.abs(j1.y - honest) < 0.05,
       `after a round anchored 10.6 m up, the junction re-agrees on the roads' own beds (${j1.y.toFixed(2)} m, honest ${honest.toFixed(2)} m)`);
console.log(process.exitCode ? 'check-junction-memory: FAILED' : 'check-junction-memory: all ok');
