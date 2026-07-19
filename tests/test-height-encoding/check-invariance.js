//check-invariance — THE headline check for the encoding/authoring split.
//
//Sample getHeightAt across the world, then change bounds.verticalRange to something
//wildly different and sample again. Every metre reading must be BIT-IDENTICAL.
//
//This is the exact regression that motivated the feature: with one coupled field,
//moving the ceiling 220 -> 2000 multiplied every height by ~9. Small hills became
//mountains. If this check ever fails, some consumer went back to reading the
//authoring range as a decode denominator.
const C = require('./common');

const ALand = C.loadRuntime();
const hill = (wx, wz) => 0.25 + 0.2 * Math.sin(wx / 40) * Math.cos(wz / 40);

//--- 1. getHeightAt is invariant to the authoring range --------------------
{
  const bounds = { size: [256, 256], heightEncoding: [-50, 2000], verticalRange: [-50, 220] };
  const w = C.makeWorld(ALand, bounds, hill);
  const pts = C.samplePoints(w.worldSize, 100);

  const before = pts.map(([x, z]) => w.director.getHeightAt(x, z));

  //Everything the author can legally do to the clamp.
  const ranges = [[-50, 2000], [0, 100], [-500, 8000], [-10, 15]];
  let worst = 0, worstRange = null;
  for(const r of ranges){
    bounds.verticalRange = r;
    const after = pts.map(([x, z]) => w.director.getHeightAt(x, z));
    for(let i = 0; i < before.length; i++){
      const d = Math.abs(after[i] - before[i]);
      if(d > worst){ worst = d; worstRange = r; }
    }
  }
  C.check(worst === 0,
    `getHeightAt is bit-identical across ${ranges.length} authoring ranges — max drift ${worst.toExponential(2)} m` +
    (worst ? ` (worst at verticalRange ${JSON.stringify(worstRange)})` : ''));
}

//--- 2. …and it DOES track the encoding ------------------------------------
//The mirror image: if nothing moved when the encoding changed, the accessor would
//be reading a constant and check 1 would pass vacuously.
{
  const bounds = { size: [256, 256], heightEncoding: [0, 100], verticalRange: [0, 100] };
  const w = C.makeWorld(ALand, bounds, hill);
  const pt = [128, 128];

  const stored = 0.25 + 0.2 * Math.sin(pt[0] / 40) * Math.cos(pt[1] / 40);
  const at100 = w.director.getHeightAt(pt[0], pt[1]);
  bounds.heightEncoding = [0, 1000];
  const at1000 = w.director.getHeightAt(pt[0], pt[1]);

  //Bilinear over a smooth field ~= the analytic value; compare against the decode
  //identity rather than a hardcoded number.
  const ok100  = Math.abs(at100  - stored * 100)  < 0.5;
  const ok1000 = Math.abs(at1000 - stored * 1000) < 5.0;
  C.check(ok100 && ok1000,
    `getHeightAt tracks the encoding — ${at100.toFixed(2)} m at [0,100], ${at1000.toFixed(2)} m at [0,1000] ` +
    `(stored ${stored.toFixed(4)})`);
  C.check(Math.abs(at1000 / at100 - 10) < 0.01,
    `10x encoding span = 10x metres — ratio ${(at1000 / at100).toFixed(4)}`);
}

//--- 3. A pre-migration map (verticalRange only) decodes exactly as before ---
//The fallback in ALand.core.heightEncoding is load-bearing: every existing test
//suite and every un-migrated map.json on disk relies on it.
{
  const legacy = { size: [256, 256], verticalRange: [0, 100] };
  const split  = { size: [256, 256], heightEncoding: [0, 100], verticalRange: [0, 100] };
  const wl = C.makeWorld(ALand, legacy, hill);
  const ws = C.makeWorld(ALand, split,  hill);
  const pts = C.samplePoints(256, 100);

  let worst = 0;
  for(const [x, z] of pts){
    const d = Math.abs(wl.director.getHeightAt(x, z) - ws.director.getHeightAt(x, z));
    if(d > worst) worst = d;
  }
  C.check(worst === 0, `legacy verticalRange-only map decodes identically to the migrated split — max diff ${worst.toExponential(2)} m`);
}

//--- 4. The migration itself is a no-op by construction ---------------------
//heightEncoding seeded FROM verticalRange must reproduce the legacy decode exactly,
//which is what makes the migration safe to run against existing projects on disk.
{
  const pre  = { size: [256, 256], verticalRange: [-50, 2000] };
  const post = { size: [256, 256], heightEncoding: [-50, 2000], verticalRange: [-50, 2000] };
  const wp = C.makeWorld(ALand, pre,  hill);
  const wq = C.makeWorld(ALand, post, hill);

  let worst = 0;
  for(const [x, z] of C.samplePoints(256, 100)){
    const d = Math.abs(wp.director.getHeightAt(x, z) - wq.director.getHeightAt(x, z));
    if(d > worst) worst = d;
  }
  C.check(worst === 0, `migration (heightEncoding := verticalRange) changes no height — max diff ${worst.toExponential(2)} m`);
}

C.finish();
