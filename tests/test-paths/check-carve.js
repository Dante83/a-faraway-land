//check-carve — the roadbed delta grid: full indent inside the width, smooth shoulder
//falloff across the feather, exact zero beyond reach, and cell-centre addressing that
//matches LayerReplay.applyBakeAssetToTile's convention ((i+0.5)/w of the span).
const { loadSolver, loadMeshBuilder, flat, ramp, assert, approx } = require('./common');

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

//── the surface offset is SIGNED: dirt paths sink, roads and sidewalks crown ──
//Same route, same ground, offset flipped. A raised path must FILL across its whole width
//and ramp back DOWN to grade across the shoulder — the mirror image of the indent above,
//not a special case bolted on.
{
  const ground = flat(10);
  function build(params){
    const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: 100 }],
                          curve: 'line', sampleHeight: ground,
                          params: Object.assign({ widthM: 4, featherM: 2, maxGradePct: 8 }, params) });
    return PS.rasterizeCarve(sv, { sampleHeight: ground, gridSpacing: 0.5 });
  }

  const up = build({ surfaceOffsetM: 0.12 });
  const onUp = gridAt(up, 0.9, 50);
  assert(onUp != null && approx(onUp, 0.12, 0.02), `a RAISED path fills across its width (got ${onUp && onUp.toFixed(3)} m, want +0.120)`);
  const upShoulder = gridAt(up, 3.0, 50);
  assert(upShoulder != null && upShoulder > 0.01 && upShoulder < 0.12,
         `...and its embankment ramps back down to grade (got ${upShoulder && upShoulder.toFixed(3)} m, want between 0 and +0.12)`);
  const upOut = gridAt(up, 7.5, 50);
  assert(upOut === 0 || upOut == null, `...and reaches exactly grade beyond the shoulder (got ${upOut})`);

  //Sign symmetry: ±offset on flat ground are mirror images. If they are not, the raise is
  //being clamped by an earthworks budget it should never have touched — surfaceOffsetM is
  //a surface treatment laid ON the solved profile, not part of it.
  const down = build({ surfaceOffsetM: -0.12 });
  let worst = 0, n = 0;
  for(let d = 0; d <= 4.2; d += 0.25){
    const a = gridAt(up, d, 50), b = gridAt(down, d, 50);
    if(a == null || b == null) continue;
    worst = Math.max(worst, Math.abs(a + b)); n++;
  }
  assert(n > 10 && worst < 1e-5, `±offset are exact mirrors on flat ground (${n} samples, worst |up+down| ${worst.toExponential(1)} m) — a raise clamped by maxFillM would break this`);
}

//── the legacy carveDepthM migration lands on the IDENTICAL bed ──
//Routes drawn before the offset was signed carry only carveDepthM, which always meant
//"indent". PathSolve._params migrates them to -carveDepthM. Old saves must not shift by so
//much as a millimetre, or every road in every existing project moves the first time it
//re-solves.
{
  const ground = ramp(0.08);
  const pts = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 60 }, { x: 0, y: 0, z: 120 }];
  function grid(params){
    const sv = PS.solve({ points: pts, curve: 'line', sampleHeight: ground,
                          params: Object.assign({ widthM: 5, featherM: 2 }, params) });
    return PS.rasterizeCarve(sv, { sampleHeight: ground, gridSpacing: 0.5 });
  }
  const legacy = grid({ carveDepthM: 0.09 });
  const signed = grid({ surfaceOffsetM: -0.09 });
  assert(legacy.delta.length === signed.delta.length, 'same grid shape both ways');
  let worst = 0;
  for(let i = 0; i < legacy.delta.length; i++) worst = Math.max(worst, Math.abs(legacy.delta[i] - signed.delta[i]));
  assert(worst === 0, `a legacy carveDepthM def carves the byte-identical bed (worst Δ ${worst})`);

  //An explicit surfaceOffsetM always beats a stale carveDepthM sitting beside it.
  const both = grid({ carveDepthM: 0.09, surfaceOffsetM: 0.2 });
  let maxD = -1e9;
  for(let i = 0; i < both.delta.length; i++) maxD = Math.max(maxD, both.delta[i]);
  assert(maxD > 0.15, `an explicit surfaceOffsetM wins over a legacy carveDepthM beside it (max delta ${maxD.toFixed(3)} m)`);
}

//── the shoulder is its own width, independent of the paint feather ──
//featherM is the ribbon's paint blend; shoulderM is the earthworks bank. A wide embankment
//must not drag the painted road out with it, so they had to stop being one number.
{
  const ground = flat(10);
  function reach(params){
    const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 60 }],
                          curve: 'line', sampleHeight: ground,
                          params: Object.assign({ widthM: 4, featherM: 2, surfaceOffsetM: -0.1 }, params) });
    const g = PS.rasterizeCarve(sv, { sampleHeight: ground, gridSpacing: 0.5 });
    let far = 0;
    for(let d = 2; d < 20; d += 0.5) if(Math.abs(gridAt(g, d, 30) || 0) > 1e-6) far = d;
    return far;
  }
  const narrow = reach({});                  //shoulder defaults to featherM = 2
  const wide = reach({ shoulderM: 6 });
  assert(wide > narrow + 2, `a wider shoulder banks further out (feather-default ${narrow} m vs shoulderM 6 → ${wide} m)`);

  //And the paint ribbon does NOT follow it out there — that is the whole point of the split.
  const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 60 }], curve: 'line', sampleHeight: ground,
                        params: { widthM: 4, featherM: 2, shoulderM: 6, surfaceOffsetM: -0.1 } });
  const paint = PS.ribbonSampler(sv);
  assert(paint(5.0, 30) === 0, `the paint ribbon still stops at featherM (weight at 5 m = ${paint(5.0, 30)}) while the bank runs to 6 m`);
}

//── the strip's cross-section: unchanged when sunk, kerbed when raised ──
//The terrain shoulder is a smoothstep over shoulderM — a soft ramp, which can never read as
//a kerb. So a raised route's kerb has to come from the MESH. The sunken profile is the
//historical one and must not move by a millimetre, or every existing road's strip shifts.
{
  const RMB = loadMeshBuilder();
  const ground = flat(10);
  const mk = (off) => PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 40 }],
                                 curve: 'line', sampleHeight: ground,
                                 params: { widthM: 4, featherM: 2, surfaceOffsetM: off } });

  //Sunken: the historical 7 columns at ±(half+0.4), ±half, ±half/2, 0 with skirts only.
  const sunk = RMB.crossSectionForTest(mk(-0.08), { widthM: 4, sinkM: 0.04 }, 0);
  assert(sunk.lat.length === 7 && sunk.drop.length === 7,
         `a sunken route keeps the historical 7-column strip (got ${sunk.lat.length})`);
  assert(sunk.lat.join() === [-2.4, -2, -1, 0, 1, 2, 2.4].join(),
         `...at exactly the historical offsets (${sunk.lat.join()})`);
  assert(sunk.drop[1] === 0 && sunk.drop[5] === 0 && approx(sunk.drop[0], 0.45 + 0.04, 1e-9),
         `...with the road top flat across the width and only the skirts buried (${sunk.drop.join()})`);

  //Raised: two extra columns just outboard of the road edge, dropped by the FULL offset —
  //a near-vertical face from road top down to grade.
  const up = RMB.crossSectionForTest(mk(0.15), { widthM: 4, sinkM: 0.04 }, 0);
  assert(up.lat.length === 9, `a raised route grows a kerb (got ${up.lat.length} columns, want 9)`);
  const iEdge = up.lat.indexOf(2), iKerb = iEdge + 1;
  assert(up.drop[iEdge] === 0 && approx(up.drop[iKerb], 0.15, 1e-9),
         `the kerb face drops the full offset (road top ${up.drop[iEdge]} → ${up.drop[iKerb]} m)`);
  assert(up.lat[iKerb] - up.lat[iEdge] <= 0.06 + 1e-9,
         `...over a face narrow enough to read as sharp (${(up.lat[iKerb] - up.lat[iEdge]).toFixed(3)} m wide)`);
  assert(up.drop[8] > up.drop[iKerb] + 0.4,
         `and the skirt still buries BELOW the kerb bottom (skirt ${up.drop[8].toFixed(3)} vs kerb ${up.drop[iKerb]} m) — measured from the road top, a skirt that forgot the offset would float inside the kerb`);

  //Symmetric, always — an asymmetric strip would twist the UVs across the centerline.
  for(const xs of [sunk, up]){
    let sym = true;
    for(let i = 0; i < xs.lat.length; i++){
      const j = xs.lat.length - 1 - i;
      if(Math.abs(xs.lat[i] + xs.lat[j]) > 1e-9 || Math.abs(xs.drop[i] - xs.drop[j]) > 1e-9) sym = false;
    }
    assert(sym, `the ${xs.lat.length}-column cross-section is symmetric about the centerline`);
  }

  //A hair above grade is not a kerb — it degenerates to the flat profile rather than
  //emitting two columns 3 mm apart that z-fight each other.
  assert(RMB.crossSectionForTest(mk(0.003), { widthM: 4 }, 0).lat.length === 7,
         'a 3 mm raise stays flat rather than growing a degenerate kerb');
}

//── the road runs out into the terrain instead of stopping dead ──
//An end used to be a guillotine: full-width cobbles on one row, bare grass on the next, with
//the carve's indent stopping just as abruptly. Paint, carve and mesh now fade over one shared
//distance — three separate falloffs would drift apart and leave paint with no road under it.
{
  const ground = flat(10);
  const pts = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 60 }, { x: 0, y: 0, z: 120 }];
  const mk = (p) => PS.solve({ points: pts, curve: 'line', sampleHeight: ground,
                               params: Object.assign({ widthM: 4, featherM: 2, surfaceOffsetM: -0.1 }, p) });

  const sv = mk({ endFadeM: 6 });
  const fade = PS.endFade(sv);
  assert(fade, 'an open route gets an end fade');
  assert(fade(0) === 0 && fade(sv.length) === 0, 'it is zero at both ends');
  assert(fade(sv.length / 2) === 1, 'and full strength through the middle');
  assert(fade(3) > 0 && fade(3) < 1, `smoothstepping between (weight ${fade(3).toFixed(3)} at 3 m in)`);
  //Monotone, or the road would thicken and thin as it ran out.
  let mono = true, prev = -1;
  for(let d = 0; d <= 6; d += 0.5){ const v = fade(d); if(v < prev - 1e-9) mono = false; prev = v; }
  assert(mono, 'and rises monotonically from the end inward');

  //The PAINT fades with it — this is what stops a rectangle of cobble texture outliving the
  //road mesh that dived under the grass.
  const paint = PS.ribbonSampler(sv);
  assert(paint(0, 0.2) < paint(0, 30), `the ribbon paint fades toward the end (${paint(0, 0.2).toFixed(3)} vs ${paint(0, 30).toFixed(3)} mid-route)`);

  //And so does the CARVE: the ground at the very end is left as it was found.
  const gridAtEnd = PS.rasterizeCarve(sv, { sampleHeight: ground, gridSpacing: 0.5 });
  const endDelta = Math.abs(gridAt(gridAtEnd, 0, 0.25) || 0);
  const midDelta = Math.abs(gridAt(gridAtEnd, 0, 60) || 0);
  assert(endDelta < midDelta * 0.5,
    `the carve relaxes back to untouched ground at the end (|Δ| ${endDelta.toFixed(3)} vs ${midDelta.toFixed(3)} mid-route)`);

  //Off by default? No — but it must be switchable, and 0 has to mean the historical hard stop.
  const hard = mk({ endFadeM: 0 });
  assert(PS.endFade(hard) === null, 'endFadeM 0 disables it entirely');
  const hardGrid = PS.rasterizeCarve(hard, { sampleHeight: ground, gridSpacing: 0.5 });
  assert(Math.abs(gridAt(hardGrid, 0, 0.25) || 0) > 0.05,
    'and then the carve still runs full-depth to the last centimetre, as it always did');

  //A fade longer than the route cannot eat past the middle and invert itself.
  const shortSv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 8 }], curve: 'line',
                             sampleHeight: ground, params: { widthM: 4, endFadeM: 50 } });
  const shortFade = PS.endFade(shortSv);
  let ok = true;
  for(let d = 0; d <= shortSv.length; d += 0.5){ const v = shortFade(d); if(v < 0 || v > 1) ok = false; }
  assert(ok, 'a fade longer than the route stays inside 0..1 rather than inverting');
  assert(shortFade(shortSv.length / 2) > 0, 'and leaves something of the road in the middle');
}


//── THE ROAD IS FLAT AT ITS OWN EDGE, AFTER RECONSTRUCTION ────────────────────────────────────
//
//Every assertion above reads the delta grid at CELL CENTRES, which is not how the terrain ever
//sees it. applyBakeAssetToTile reconstructs the grid BILINEARLY between centres (LayerReplay.js
//:228 — the box radius comes out at ~0.5 cells at LOD 0, which is bilinear), and that is the
//surface the ribbon has to sit on.
//
//Testing the analytic weight instead of its reconstruction is a control that passes trivially:
//`t = 1` for `d <= halfW` is trivially true, and was true all the way through the bug. With the
//plateau ending exactly at the road's edge, the last fully-cut sample sits half a cell INSIDE
//the road and the first shoulder sample half a cell outside, so the reconstruction is already
//ramping at d = halfW and the uphill shoulder is left standing by (cross-slope x half a cell).
//That is the terrain lapping over the outer metre of a road on a cross-slope.
//
//So: carve a road across a 30% CROSS-slope (the case that shows it; on the flat every profile
//looks perfect), reconstruct the way the terrain does, and ask whether the finished ground is
//the roadbed all the way out to the edge.
{
  const CROSS = 0.30;                        //30% side-slope, rising with +x
  const cross = (x, z) => 40 + CROSS * x;
  //Down +z, so the slope runs straight across the road.
  const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 60 }, { x: 0, y: 0, z: 120 }],
                        curve: 'line', sampleHeight: cross,
                        params: { widthM: 6, featherM: 2, surfaceOffsetM: -0.08, maxGradePct: 8 } });
  const SPACING = 1;                          //what the editor actually files (layer-bridge: gridSpacing 1)
  const grid = PS.rasterizeCarve(sv, { sampleHeight: cross, gridSpacing: SPACING });

  //applyBakeAssetToTile's own addressing and its own reconstruction.
  function reconstruct(wx, wz){
    const fx = (wx - grid.originX) / grid.spanX * grid.w - 0.5;
    const fz = (wz - grid.originZ) / grid.spanZ * grid.h - 0.5;
    const cx = Math.max(0, Math.min(grid.w - 1, fx)), cz = Math.max(0, Math.min(grid.h - 1, fz));
    const x0 = Math.floor(cx), z0 = Math.floor(cz);
    const x1 = Math.min(grid.w - 1, x0 + 1), z1 = Math.min(grid.h - 1, z0 + 1);
    const tx = cx - x0, tz = cz - z0;
    return grid.delta[z0 * grid.w + x0] * (1 - tx) * (1 - tz) +
           grid.delta[z0 * grid.w + x1] * tx * (1 - tz) +
           grid.delta[z1 * grid.w + x0] * (1 - tx) * tz +
           grid.delta[z1 * grid.w + x1] * tx * tz;
  }

  const AT = 60, halfW = 3;
  const bed = PS.frameAt(sv, AT).y + sv.params.surfaceOffsetM;
  //Across the road top, edge to edge, at the resolution the strip lays its own columns.
  let worst = 0, worstX = 0;
  for(let lat = -halfW; lat <= halfW + 1e-9; lat += 0.25){
    const carved = cross(lat, AT) + reconstruct(lat, AT);
    const err = carved - bed;                 //positive: ground standing OVER the roadbed
    if(err > worst){ worst = err; worstX = lat; }
  }
  assert(worst < 0.01,
    `the carved ground is the roadbed all the way to the road's edge on a ${(CROSS * 100)}% ` +
    `cross-slope (worst ${(worst * 100).toFixed(1)} cm standing proud, at lat ${worstX.toFixed(2)} m) ` +
    `— measured through the BILINEAR reconstruction the terrain uses, not at cell centres`);

  //The control, and it is the whole point: with the plateau stopping at the road's edge the same
  //measurement fails. Re-weight the grid by hand to the old rule and confirm it does.
  {
    const feather = 2;
    const old = new Float32Array(grid.delta.length);
    for(let py = 0; py < grid.h; py++){
      const wz = grid.originZ + (py + 0.5) / grid.h * grid.spanZ;
      for(let px = 0; px < grid.w; px++){
        const wx = grid.originX + (px + 0.5) / grid.w * grid.spanX;
        const d = Math.abs(wx);               //the route runs down x = 0
        if(d > halfW + feather) continue;
        let t = d <= halfW ? 1 : 1 - (d - halfW) / feather;
        t = t * t * (3 - 2 * t);
        const profY = PS.frameAt(sv, wz).y + sv.params.surfaceOffsetM;
        old[py * grid.w + px] = (profY - cross(wx, wz)) * t;
      }
    }
    const keep = grid.delta; grid.delta = old;
    let oldWorst = 0;
    for(let lat = -halfW; lat <= halfW + 1e-9; lat += 0.25){
      const err = cross(lat, AT) + reconstruct(lat, AT) - bed;
      if(err > oldWorst) oldWorst = err;
    }
    grid.delta = keep;
    assert(oldWorst > 0.04,
      `(control: the old plateau — full cut only out to halfW — leaves ` +
      `${(oldWorst * 100).toFixed(1)} cm of hillside standing on the road's uphill edge, so this ` +
      `test can actually fail)`);
  }

  //And the shoulder is not COMPRESSED by the plateau — the bank starts one cell further out, it
  //does not get steeper. Its two ends are both smeared by reconstruction (they sit between a
  //fully-weighted cell and a partial one), so what is worth pinning is the run between them:
  //the bank climbs monotonically from the roadbed back to the untouched hillside, and takes the
  //shoulder's whole width plus the reconstruction's own cell to do it.
  let prev = -1e9, monoBank = true, regained = null;
  for(let lat = halfW; lat <= halfW + SPACING + 2 + SPACING + 1e-9; lat += 0.25){
    const carved = cross(lat, AT) + reconstruct(lat, AT);
    if(carved < prev - 1e-6) monoBank = false;
    prev = carved;
    if(regained === null && Math.abs(carved - cross(lat, AT)) < 0.005) regained = lat;
  }
  assert(monoBank, 'the uphill bank climbs monotonically from the roadbed back to grade — a dip ' +
    'in it is the plateau eating into the shoulder rather than displacing it');
  assert(regained != null && regained >= halfW + SPACING + 2 - 0.5,
    `and takes the shoulder's whole 2 m to do it, starting a cell out rather than being ` +
    `squeezed into what the plateau left (back at grade by lat ${regained} m, ` +
    `road edge ${halfW} m)`);
}

//BALLAST TROUGH: a mesh-kit route sinks the ground under its kit by troughM, full depth across
//troughWidthM, back to the plain carve by troughWidthM/2 + troughFeatherM. The mesh stays on
//`y + surfaceOffsetM`, so the trough is the clearance between ballast and ground — a 4-9 cm
//ballast slab sunk 12 cm into flat ground (starry-desert's railway) had the sand show through it.
{
  const ground = flat(10);
  const solveWith = (params) => PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: 100 }],
                        curve: 'line', sampleHeight: ground,
                        params: Object.assign({ widthM: 2, featherM: 2, surfaceOffsetM: 0, maxGradePct: 8, endFadeM: 0 }, params) });
  const plain = solveWith({}), tr = solveWith({ troughM: 0.3, troughWidthM: 2.3, troughFeatherM: 0.5 });
  const gPlain = PS.rasterizeCarve(plain, { sampleHeight: ground, gridSpacing: 0.25 });
  const gTr = PS.rasterizeCarve(tr, { sampleHeight: ground, gridSpacing: 0.25 });
  const at = (g, x) => gridAt(g, x, 50);
  assert(approx(at(gTr, 0) - at(gPlain, 0), -0.3, 0.005), `full trough depth on the centreline (got ${(at(gTr, 0) - at(gPlain, 0)).toFixed(3)} m)`);
  assert(approx(at(gTr, 1.0) - at(gPlain, 1.0), -0.3, 0.005), 'full depth across troughWidthM');
  const mid = at(gTr, 1.4) - at(gPlain, 1.4);
  assert(mid < -0.01 && mid > -0.3, `ramps back over the feather (got ${mid.toFixed(3)} m at 1.4 m)`);
  assert(approx(at(gTr, 1.75) - at(gPlain, 1.75), 0, 0.005), 'back to the plain carve by troughWidthM/2 + feather');
  assert(approx(at(gTr, 6) || 0, at(gPlain, 6) || 0, 1e-9), 'nothing changes outside the carve');
  assert(approx(PS.troughDepthAt(tr)(50), 0.3, 1e-9) && PS.troughDepthAt(plain)(50) === 0, 'troughDepthAt reports what the carve applied');
  assert(JSON.stringify(PS.rasterizeCarve(solveWith({ troughM: 0 }), { sampleHeight: ground, gridSpacing: 0.25 }).delta) === JSON.stringify(gPlain.delta),
         'troughM 0 is byte-identical to no trough');
}

console.log(process.exitCode ? 'check-carve: FAILURES' : 'check-carve: all ok');
