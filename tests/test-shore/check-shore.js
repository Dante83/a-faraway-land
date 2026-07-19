//check-shore.js — ShoreBake guard checks over a synthetic island.
//
//World: 1024×1024 m at n=256 (4 m cells), verticalRange 100 m. Terrain = a big
//smooth cone island peaking at 60 m in the centre, floor at 0 m; sea level 20 m,
//so the shoreline is (nearly) a circle of known radius — every property of the
//sculpt is checkable analytically: the beach band rises from the waterline at
//beachSlope, the shelf reaches shelfDepth by the band edge, the waterline itself
//is pinned (≈ sea level), nothing outside the bands moves, the result is
//deterministic, and there are no jump discontinuities.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/ShoreBake.js'), 'utf8'))(ALand);
const SB = ALand.runtime.terrain.ShoreBake;

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

const N = 256, WORLD = 1024, VSCALE = 100, SEA_M = 20;
const CELL = WORLD / N;
const CXW = WORLD / 2, PEAK = 60, ISLAND_R = 320;   //cone: 60 m at centre → 0 m at r=320

function islandHeights(){
  const h = new Float32Array(N * N);
  for(let j = 0; j < N; j++){
    for(let i = 0; i < N; i++){
      const wx = (i + 0.5) * CELL, wz = (j + 0.5) * CELL;
      const r = Math.hypot(wx - CXW, wz - CXW);
      h[j * N + i] = Math.max(0, PEAK * (1 - r / ISLAND_R)) / VSCALE;
    }
  }
  return h;
}

//silt: 0 here — the band checks are analytic against the raw profiles; the silt
//pass (defaults ON in the editor) gets its own jagged-seafloor block below.
const PARAMS = { beachWidth: 40, beachSlope: 3, shelfWidth: 120, shelfDepth: 10, feather: 0.4, silt: 0 };
const runOnce = () => SB.run({
  heights: islandHeights(), n: N, worldX: WORLD, worldZ: WORLD,
  vScale: VSCALE, seaN: SEA_M / VSCALE, params: PARAMS
});

const res = runOnce();
check(!!res && res.shoreline > 0, 'shoreline found on the island', res && `${res.shoreline} boundary texels`);

//Analytic shoreline radius: PEAK(1 − r/R) = SEA → r = R(1 − SEA/PEAK).
const SHORE_R = ISLAND_R * (1 - SEA_M / PEAK);
const h0 = islandHeights();
const after = new Float32Array(N * N);
for(let i = 0; i < N * N; i++) after[i] = h0[i] + res.delta[i];
const heightAtR = (r) => {
  //Sample along +x from the island centre at radius r (metres → cell coords).
  const wx = CXW + r, wz = CXW;
  const i = Math.round(wx / CELL - 0.5), j = Math.round(wz / CELL - 0.5);
  return after[j * N + i] * VSCALE;
};

//Waterline pinned: height at the shoreline radius ≈ sea level (within a cell's slope).
{
  const h = heightAtR(SHORE_R);
  check(Math.abs(h - SEA_M) < 1.5, 'waterline pinned at sea level', `${h.toFixed(2)}m vs ${SEA_M}m`);
}

//Beach: inside the un-feathered core (d ≈ 15 m onshore), height ≈ sea + d·tan(slope).
{
  const d = 15;
  const want = SEA_M + d * Math.tan(PARAMS.beachSlope * Math.PI / 180);
  const got = heightAtR(SHORE_R - d);
  check(Math.abs(got - want) < 0.8, 'beach plane at the target slope', `${got.toFixed(2)}m vs ${want.toFixed(2)}m`);
}

//Shelf: offshore at d ≈ 60 m (half the band, inside the feather), depth ≈ profile.
{
  const d = 60;
  const want = SEA_M - PARAMS.shelfDepth * Math.pow(d / PARAMS.shelfWidth, 1.4);
  const got = heightAtR(SHORE_R + d);
  //Feather starts at 60% of the band → d=60 is right at its start; allow the blend margin.
  check(Math.abs(got - want) < 1.2, 'offshore shelf follows the ramp', `${got.toFixed(2)}m vs ${want.toFixed(2)}m`);
}

//Scoping: far inland (island peak) and far out to sea are untouched.
{
  const peakI = (N / 2) * N + (N / 2);
  const seaFarI = 4 * N + 4;   //corner, ~600 m from shore
  check(res.delta[peakI] === 0 && res.delta[seaFarI] === 0, 'outside both bands untouched',
    `peak Δ ${res.delta[peakI]}, far-sea Δ ${res.delta[seaFarI]}`);
}

//Determinism.
{
  const res2 = runOnce();
  let eq = res2.delta.length === res.delta.length;
  for(let i = 0; eq && i < res.delta.length; i++) eq = res.delta[i] === res2.delta[i];
  check(eq, 'repeat run is byte-equal');
}

//Sand coverage: 1 on the beach core, still sandy at the waterline's wet side,
//faded out by 80% of the shelf, zero far inland / far out to sea.
{
  const covAtR = (r) => {
    const i = Math.round((CXW + r) / CELL - 0.5), j = Math.round(CXW / CELL - 0.5);
    return res.cov[j * N + i];
  };
  const onBeach = covAtR(SHORE_R - 10);            //mid-beach
  const wetSand = covAtR(SHORE_R + 8);             //just underwater
  const outPast = covAtR(SHORE_R + PARAMS.shelfWidth * 0.85);
  const inland = covAtR(SHORE_R - PARAMS.beachWidth - 40);
  check(onBeach > 0.95, 'sand coverage full on the beach', onBeach.toFixed(3));
  check(wetSand > 0.85, 'sand visible through the shallows', wetSand.toFixed(3));
  check(outPast < 0.05, 'sand fades out before the drop', outPast.toFixed(3));
  check(inland === 0, 'no sand inland of the beach', String(inland));
}

//Continuity: no jump anywhere in the sculpted surface (adjacent cells ≤ a steep-but-
//sane bound; the island cone itself moves 0.75 m/cell, the beach less).
{
  let maxD = 0;
  for(let j = 0; j < N; j++){
    for(let i = 0; i < N - 1; i++){
      const k = j * N + i;
      const dd = Math.abs(after[k + 1] - after[k]) * VSCALE;
      if(dd > maxD) maxD = dd;
    }
  }
  check(maxD < 2.5, 'no jump discontinuities', `max adjacent step ${maxD.toFixed(2)}m over ${CELL}m cells`);
}

//No shoreline cases → null.
{
  const flat = new Float32Array(N * N).fill(0.9);   //all land
  check(SB.run({ heights: flat, n: N, worldX: WORLD, worldZ: WORLD, vScale: VSCALE, seaN: 0.2, params: PARAMS }) === null,
    'all-land world → null (nothing to sculpt)');
  const deep = new Float32Array(N * N).fill(0.05);  //all water
  check(SB.run({ heights: deep, n: N, worldX: WORLD, worldZ: WORLD, vScale: VSCALE, seaN: 0.2, params: PARAMS }) === null,
    'all-water world → null');
}

//--- LAKE MODE: the seed's connected basin is the only water that gets shored ------
//Terrain: 50 m plateau with TWO paraboloid bowls (floors 20 m) at A and B, lake
//level 40 m — both bowls are "wet" at that level, but only the seeded one may
//sculpt. The other bowl and everywhere else must be byte-untouched.
{
  const AX = 300, AZ = 300, BX = 730, BZ = 730, BOWL_R = 120;
  const bowls = new Float32Array(N * N);
  for(let j = 0; j < N; j++){
    for(let i = 0; i < N; i++){
      const wx = (i + 0.5) * CELL, wz = (j + 0.5) * CELL;
      let hM = 50;
      const rA = Math.hypot(wx - AX, wz - AZ), rB = Math.hypot(wx - BX, wz - BZ);
      if(rA < BOWL_R) hM = 20 + 30 * (rA / BOWL_R) * (rA / BOWL_R);
      if(rB < BOWL_R) hM = 20 + 30 * (rB / BOWL_R) * (rB / BOWL_R);
      bowls[j * N + i] = hM / VSCALE;
    }
  }
  const LAKE_PARAMS = { beachWidth: 12, beachSlope: 8, shelfWidth: 40, shelfDepth: 6, feather: 0.4, silt: 0 };
  const seedA = { x: Math.floor(AX / WORLD * N), y: Math.floor(AZ / WORLD * N) };
  const lres = SB.run({ heights: bowls, n: N, worldX: WORLD, worldZ: WORLD,
                        vScale: VSCALE, seaN: 40 / VSCALE, seed: seedA, params: LAKE_PARAMS });
  check(!!lres && lres.shoreline > 0, 'lake mode: seeded basin has a shoreline');
  //Bowl B (identical geometry, unseeded) must be completely untouched.
  let bTouched = 0, aTouched = 0;
  for(let j = 0; j < N; j++){
    for(let i = 0; i < N; i++){
      const wx = (i + 0.5) * CELL, wz = (j + 0.5) * CELL;
      const d = lres.delta[j * N + i];
      if(d === 0) continue;
      if(Math.hypot(wx - BX, wz - BZ) < BOWL_R + 60) bTouched++;
      if(Math.hypot(wx - AX, wz - AZ) < BOWL_R + 60) aTouched++;
    }
  }
  check(bTouched === 0, 'lake mode: the OTHER basin at the same level is untouched', `${bTouched} texels`);
  check(aTouched > 0, 'lake mode: the seeded basin was sculpted', `${aTouched} texels`);
  //Steeper lake bank: 6 m inside the un-feathered beach band, height ≈ level + d·tan(8°).
  {
    const after2 = new Float32Array(N * N);
    for(let i = 0; i < N * N; i++) after2[i] = bowls[i] + lres.delta[i];
    //Lake shoreline radius in bowl A: 20 + 30 (r/R)² = 40 → r = R·√(2/3).
    const shoreR = BOWL_R * Math.sqrt(2 / 3);
    const d = 6;
    const want = 40 + d * Math.tan(LAKE_PARAMS.beachSlope * Math.PI / 180);
    const i2 = Math.round((AX + shoreR + d) / CELL - 0.5), j2 = Math.round(AZ / CELL - 0.5);
    const got = after2[j2 * N + i2] * VSCALE;
    check(Math.abs(got - want) < 1.0, 'lake mode: steeper bank at the lake preset slope',
      `${got.toFixed(2)}m vs ${want.toFixed(2)}m`);
  }
  //Seed on dry ground (plateau corner) → null.
  const dry = SB.run({ heights: bowls, n: N, worldX: WORLD, worldZ: WORLD,
                       vScale: VSCALE, seaN: 40 / VSCALE, seed: { x: 4, y: 4 }, params: LAKE_PARAMS });
  check(dry === null, 'lake mode: dry seed (marker above its level) → null');
}

//--- SILT: drowned jagged terrain gets worn + sedimented -----------------------------
//Island cone + 6 m high-frequency bumps EVERYWHERE (18 m wavelength). With silt on,
//the deep floor's roughness must collapse (bumps smoothed), hollows must fill more
//than peaks shave (net positive delta — deposition beats abrasion), while the SAME
//jagged bumps on dry land stay byte-untouched. silt:0 must reproduce the old
//behavior (deep floor untouched).
{
  const jag = new Float32Array(N * N);
  for(let j = 0; j < N; j++){
    for(let i = 0; i < N; i++){
      const wx = (i + 0.5) * CELL, wz = (j + 0.5) * CELL;
      const r = Math.hypot(wx - CXW, wz - CXW);
      const cone = Math.max(0, PEAK * (1 - r / ISLAND_R));
      const bump = 6 * Math.sin(wx * 0.35) * Math.sin(wz * 0.4);
      jag[j * N + i] = Math.max(0, cone + bump) / VSCALE;
    }
  }
  const SILT_PARAMS = { beachWidth: 40, beachSlope: 3, shelfWidth: 120, shelfDepth: 10,
                        feather: 0.4, silt: 0.8, siltReach: 40 };
  const sres = SB.run({ heights: jag, n: N, worldX: WORLD, worldZ: WORLD,
                        vScale: VSCALE, seaN: SEA_M / VSCALE, params: SILT_PARAMS });
  check(!!sres, 'silt run produced a result');
  const safter = new Float32Array(N * N);
  for(let i = 0; i < N * N; i++) safter[i] = jag[i] + sres.delta[i];

  //Roughness = mean |v − 3×3 local mean|, measured over the deep annulus
  //(SHORE_R+150 .. +250 — well past the shelf band, fully silted).
  const rough = (g) => {
    let sum = 0, cnt = 0;
    for(let j = 1; j < N - 1; j++){
      for(let i = 1; i < N - 1; i++){
        const wx = (i + 0.5) * CELL, wz = (j + 0.5) * CELL;
        const r = Math.hypot(wx - CXW, wz - CXW);
        if(r < SHORE_R + 150 || r > SHORE_R + 250) continue;
        const k = j * N + i;
        const m = (g[k - N - 1] + g[k - N] + g[k - N + 1] + g[k - 1] + g[k] + g[k + 1] +
                   g[k + N - 1] + g[k + N] + g[k + N + 1]) / 9;
        sum += Math.abs(g[k] - m); cnt++;
      }
    }
    return sum / cnt;
  };
  const r0 = rough(jag), r1 = rough(safter);
  check(r1 < r0 * 0.45, 'silt collapses deep-floor roughness', `before ${r0.toExponential(2)} after ${r1.toExponential(2)}`);

  //Fill bias: net delta over the annulus is positive (hollows fill > peaks shave).
  {
    let sum = 0, cnt = 0;
    for(let j = 0; j < N; j++){
      for(let i = 0; i < N; i++){
        const wx = (i + 0.5) * CELL, wz = (j + 0.5) * CELL;
        const r = Math.hypot(wx - CXW, wz - CXW);
        if(r < SHORE_R + 150 || r > SHORE_R + 250) continue;
        sum += sres.delta[j * N + i]; cnt++;
      }
    }
    const meanM = (sum / cnt) * VSCALE;
    check(meanM > 0.05, 'deposition beats abrasion (net fill underwater)', `mean Δ ${meanM.toFixed(3)}m`);
  }

  //Dry land keeps its jaggedness: a bumpy point well inland of the beach band.
  {
    const i = Math.round((CXW - 100) / CELL - 0.5), j = Math.round(CXW / CELL - 0.5);
    check(sres.delta[j * N + i] === 0, 'jagged terrain on LAND stays untouched', String(sres.delta[j * N + i]));
  }

  //silt: 0 → the deep floor is untouched (previous behavior preserved).
  {
    const zres = SB.run({ heights: jag, n: N, worldX: WORLD, worldZ: WORLD,
                          vScale: VSCALE, seaN: SEA_M / VSCALE,
                          params: Object.assign({}, SILT_PARAMS, { silt: 0 }) });
    const i = Math.round((CXW + SHORE_R + 200) / CELL - 0.5), j = Math.round(CXW / CELL - 0.5);
    check(zres.delta[j * N + i] === 0, 'silt 0 leaves the deep floor alone');
  }
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
