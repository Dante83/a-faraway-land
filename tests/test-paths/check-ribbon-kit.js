//check-ribbon-kit — the texture ribbon sampler (coverage weights by distance to the
//centerline) and the deterministic kit walk (pieces end-to-end on the roadbed profile).
const { loadSolver, flat, ramp, mulberry32, assert, approx } = require('./common');

const PS = loadSolver();

//--- ribbon sampler -------------------------------------------------------------
{
  const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: 100 }],
                        curve: 'line', sampleHeight: flat(10),
                        params: { widthM: 4, featherM: 2 } });
  const w = PS.ribbonSampler(sv, 4, 2);
  assert(approx(w(0, 50), 1), 'centerline weight = 1');
  assert(approx(w(1.9, 50), 1), 'inside half-width weight = 1');
  const mid = w(3.0, 50);
  assert(mid > 0.2 && mid < 0.8, `mid-blend weight in (0.2, 0.8) (got ${mid.toFixed(2)})`);
  assert(w(5.0, 50) === 0, 'beyond width/2+blend weight = 0');
  assert(w(0, -20) === 0, 'off the route ends weight = 0');
  const bb = w.aabb;
  assert(bb.minX <= -4 && bb.maxX >= 4 && bb.minZ <= 0 && bb.maxZ >= 100, 'aabb covers the reach');
}

//--- kit walk -------------------------------------------------------------------
{
  //6% ramp under an 8% limit: the roadbed IS the ground, so piece pitch is the ramp's.
  const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: 100 }],
                        curve: 'line', sampleHeight: ramp(0.06),
                        params: { maxGradePct: 8 } });
  const kit = { start: { key: 'S', lenM: 3 }, end: { key: 'E', lenM: 3 },
                repeat: [{ key: 'A', lenM: 2, weight: 1 }, { key: 'B', lenM: 2, weight: 1 }] };

  const p1 = PS.layoutKit(sv, kit, { gapM: 0, rand: mulberry32(42) });
  const p2 = PS.layoutKit(sv, kit, { gapM: 0, rand: mulberry32(42) });
  assert(p1.length > 20, `walk lays a full run (${p1.length} pieces over ${sv.length.toFixed(0)} m)`);
  assert(JSON.stringify(p1) === JSON.stringify(p2), 'same seed → identical walk (deterministic re-bake)');
  const p3 = PS.layoutKit(sv, kit, { gapM: 0, rand: mulberry32(7) });
  assert(JSON.stringify(p1) !== JSON.stringify(p3), 'different seed → different species order');

  assert(p1[0].key === 'S' && approx(p1[0].s, 1.5, 0.01), 'start piece caps the head');
  assert(p1[p1.length - 1].key === 'E' && approx(p1[p1.length - 1].s, sv.length - 1.5, 0.01), 'end piece caps the tail');

  //Repeats are contiguous: consecutive centres 2 m apart (lenM, gap 0).
  let contiguous = true;
  for(let i = 2; i < p1.length - 1; i++){
    if(!approx(p1[i].s - p1[i - 1].s, 2, 0.01)) contiguous = false;
  }
  assert(contiguous, 'repeat pieces lay end-to-end (centres lenM apart)');

  //Straight +z route → yaw 0 (kit convention: piece length along local +Z).
  assert(p1.every(p => Math.abs(p.yaw) < 1e-3), 'yaw faces along the +Z route');
  //Pieces sit ON the roadbed (y between the route's end heights) and pitch with the grade.
  const midPiece = p1[(p1.length / 2) | 0];
  assert(midPiece.y > sv.y[0] - 0.01 && midPiece.y < sv.y[sv.n - 1] + 0.01, 'piece height rides the profile');
  assert(Math.abs(midPiece.pitch - Math.atan(0.06)) < 0.02, `mid-route pitch ≈ the ramp grade (got ${midPiece.pitch.toFixed(3)} rad)`);

  //THE END CAP MEETS THE RUN. Lengths that do not divide the route used to leave everything left
  //over (up to a whole piece) as bare ground before the end cap — Dante's detached end cobbles.
  //The slack is shared across the joints instead: every joint the same, none of them big.
  {
    const odd = { start: { key: 'S', lenM: 0.9 }, end: { key: 'E', lenM: 0.9 },
                  repeat: [{ key: 'A', lenM: 1.7, weight: 1 }, { key: 'B', lenM: 1.3, weight: 1 }] };
    const lens = { S: 0.9, E: 0.9, A: 1.7, B: 1.3 };
    for(const gapM of [0, 0.1]){
      for(const seed of [1, 2, 3, 42]){
        const w = PS.layoutKit(sv, odd, { gapM, rand: mulberry32(seed) });
        let worst = 0, least = Infinity;
        for(let i = 1; i < w.length; i++){
          const joint = (w[i].s - lens[w[i].key] / 2) - (w[i - 1].s + lens[w[i - 1].key] / 2);
          worst = Math.max(worst, joint); least = Math.min(least, joint);
        }
        assert(w[w.length - 1].key === 'E' && worst - gapM < 0.15 && least > gapM - 0.15,
               `gap ${gapM}, seed ${seed}: every joint within 15 cm of the kit gap, the one before the end cap included (${least.toFixed(3)}..${worst.toFixed(3)} m)`);
      }
    }
  }

  //No pieces → empty walk, never a throw.
  assert(PS.layoutKit(sv, { repeat: [] }, {}).length === 0, 'empty kit → empty walk');

  //frameAt — the mesh builder's bending seam: position/tangent interpolation on the
  //centerline, local +X mapping that matches the THREE rotationY convention, and
  //clamping past the ends.
  const f = PS.frameAt(sv, 50);
  assert(approx(f.x, 0, 0.01) && approx(f.z, 50, 0.5), `frameAt(50) sits on the centerline (${f.x.toFixed(2)}, ${f.z.toFixed(2)})`);
  assert(approx(f.tanX, 0, 1e-3) && approx(f.tanZ, 1, 1e-3), 'frameAt tangent runs along +Z');
  //R_y(yaw)·(1,0,0) = (tanZ, 0, −tanX): local +X of a piece lands along (rightX, rightZ).
  assert(approx(f.rightX, 1, 1e-3) && approx(f.rightZ, 0, 1e-3), 'frameAt +X mapping matches the rigid-yaw convention');
  assert(approx(f.y, sv.y[Math.round(50 / (sv.s[1] - sv.s[0]))], 0.1), 'frameAt height rides the roadbed profile');
  const fEnd = PS.frameAt(sv, sv.length + 100), f0 = PS.frameAt(sv, -50);
  assert(approx(fEnd.z, 100, 0.01) && approx(f0.z, 0, 0.01), 'frameAt clamps beyond the route ends');
}

console.log(process.exitCode ? 'check-ribbon-kit: FAILURES' : 'check-ribbon-kit: all ok');
