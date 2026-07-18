//check-carve — the roadbed delta grid: full indent inside the width, smooth shoulder
//falloff across the feather, exact zero beyond reach, and cell-centre addressing that
//matches LayerReplay.applyBakeAssetToTile's convention ((i+0.5)/w of the span).
const { loadSolver, flat, ramp, assert, approx } = require('./common');

const PS = loadSolver();

//Bilinear-free direct read at the cell whose CENTRE is nearest (wx, wz).
function gridAt(grid, wx, wz){
  const px = Math.round((wx - grid.originX) / grid.spanX * grid.w - 0.5);
  const py = Math.round((wz - grid.originZ) / grid.spanZ * grid.h - 0.5);
  if(px < 0 || px >= grid.w || py < 0 || py >= grid.h) return null;
  return grid.delta[py * grid.w + px];
}

//Straight route down +z on flat ground: width 4, feather 2, indent 0.1.
{
  const ground = flat(10);
  const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: 100 }],
                        curve: 'line', sampleHeight: ground,
                        params: { widthM: 4, featherM: 2, carveDepthM: 0.1, maxGradePct: 8 } });
  const grid = PS.rasterizeCarve(sv, { sampleHeight: ground, gridSpacing: 0.5 });

  const onPath = gridAt(grid, 0.9, 50);         //inside width/2 = 2
  assert(onPath != null && approx(onPath, -0.1, 0.02), `full indent on the surface (got ${onPath && onPath.toFixed(3)} m, want −0.100)`);
  const shoulder = gridAt(grid, 3.0, 50);       //mid-feather (d=3 in [2..4])
  assert(shoulder != null && shoulder < -0.01 && shoulder > -0.1, `shoulder blends (got ${shoulder && shoulder.toFixed(3)} m, want between 0 and −0.1)`);
  const outside = gridAt(grid, 7.5, 50);        //beyond reach (2+2=4) + margin
  assert(outside === 0 || outside == null, `zero beyond the shoulder (got ${outside})`);

  //Monotone falloff across the shoulder: |delta| never grows with distance.
  let mono = true, prev = 1e9;
  for(let d = 2.0; d <= 4.2; d += 0.25){
    const v = gridAt(grid, d, 50);
    if(v == null) continue;
    if(Math.abs(v) > prev + 1e-6) mono = false;
    prev = Math.abs(v);
  }
  assert(mono, 'shoulder falloff is monotone');
}

//On a 30% ramp with an 8% limit the carve moves real earth: cut where ground is above
//the roadbed, fill where below — and the delta at the centerline reproduces (profile −
//indent − ground) exactly.
{
  const ground = ramp(0.30);
  const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 150 }, { x: 0, y: 0, z: 300 }],
                        curve: 'line', sampleHeight: ground,
                        params: { widthM: 4, featherM: 2, carveDepthM: 0.05, maxGradePct: 8 } });
  const grid = PS.rasterizeCarve(sv, { sampleHeight: ground, gridSpacing: 0.5 });
  let checked = 0, worst = 0;
  for(let i = 0; i < sv.n; i += 7){
    const want = (sv.y[i] - 0.05) - ground(sv.x[i], sv.z[i]);
    const got = gridAt(grid, sv.x[i], sv.z[i]);
    if(got == null) continue;
    worst = Math.max(worst, Math.abs(got - want));
    checked++;
  }
  assert(checked > 20 && worst < 0.12, `centerline delta = roadbed − indent − ground (${checked} samples, worst Δ ${worst.toFixed(3)} m)`);
  //A grade-limited road on a ramp must both cut and fill somewhere.
  let hasCut = false, hasFill = false;
  for(let i = 0; i < grid.delta.length; i++){
    if(grid.delta[i] < -0.2) hasCut = true;
    if(grid.delta[i] > 0.2) hasFill = true;
  }
  assert(hasCut && hasFill, 'ramp carve both cuts and fills');
}

console.log(process.exitCode ? 'check-carve: FAILURES' : 'check-carve: all ok');
