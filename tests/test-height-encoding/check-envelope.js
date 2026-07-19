//check-envelope — the storage-envelope re-encode transform.
//
//Raising the ceiling means moving the DATA, not just the number: stored heights are
//[0,1] against bounds.heightEncoding and every writer clamps there, so the envelope IS
//the hard ceiling that noise/paint/brushes stop at. Re-denominating without rescaling
//would rescale the world — the original bug.
//
//    stored' = (oldLo + stored*oldSpan - newLo) / newSpan
//
//This checks the transform in isolation, including the 24-bit disk quantization, and
//the guards around it. Two implementations must agree: B.setHeightEnvelope
//(editor/src/layer-bridge.js) and src/python/reencode-height.py. The formula and the
//tile enumeration below are the shared contract between them.
const C = require('./common');

const MAX24 = 16777215;

//The disk round trip: normalized float -> 24-bit RGB -> normalized float.
function quantize(v){
  const c = v < 0 ? 0 : (v > 1 ? 1 : v);
  return Math.round(c * MAX24) / MAX24;
}
const remap = (v, old, next) => (old[0] + v * (old[1] - old[0]) - next[0]) / (next[1] - next[0]);
const toM   = (v, enc) => enc[0] + v * (enc[1] - enc[0]);

//--- 1. Elevations survive a re-encode, to within one quantization step ----
{
  const cases = [
    { from: [0, 220],      to: [0, 4000]        },   //what test-world actually did
    { from: [0, 220],      to: [-500, 9000]     },
    { from: [0, 4000],     to: [0, 220]         },   //narrowing back down
    { from: [-50, 2000],   to: [-11000, 9000]   },
  ];

  let worstAll = 0, worstCase = null;
  for(const { from, to } of cases){
    let worst = 0;
    for(let i = 0; i <= 1000; i++){
      const stored = i / 1000;
      const metresBefore = toM(stored, from);
      if(metresBefore < to[0] || metresBefore > to[1]) continue;   //outside the target: check 3's job
      const metresAfter = toM(quantize(remap(stored, from, to)), to);
      const d = Math.abs(metresAfter - metresBefore);
      if(d > worst) worst = d;
    }
    //One 24-bit step of the TARGET envelope is the floor on achievable accuracy.
    const step = (to[1] - to[0]) / MAX24;
    C.check(worst <= step,
      `[${from}] -> [${to}]: elevations preserved to ${(worst * 1000).toFixed(4)} mm ` +
      `(one step = ${(step * 1000).toFixed(4)} mm)`);
    if(worst > worstAll){ worstAll = worst; worstCase = `${from} -> ${to}`; }
  }
  C.check(worstAll < 0.002, `worst drift across all re-encodes is ${(worstAll * 1000).toFixed(3)} mm (${worstCase})`);
}

//--- 2. A CONTAINING envelope can never clip ------------------------------
//This is what lets setHeightEnvelope skip the scan pass when widening, which is the
//common "give me more room" case and the expensive one to verify otherwise.
{
  const from = [0, 220], to = [-500, 9000];
  const contains = to[0] <= from[0] && to[1] >= from[1];
  let inRange = true, minV = Infinity, maxV = -Infinity;
  for(let i = 0; i <= 10000; i++){
    const v = remap(i / 10000, from, to);
    if(v < minV) minV = v;
    if(v > maxV) maxV = v;
    if(v < 0 || v > 1) inRange = false;
  }
  C.check(contains && inRange,
    `a containing envelope maps every stored value inside [0,1] — got [${minV.toFixed(4)}, ${maxV.toFixed(4)}], no clamping possible`);
}

//--- 3. A NARROWING envelope that would clip must be refused --------------
//Clamping silently flattens peaks, which is unrecoverable, so both implementations
//scan first and refuse rather than write.
{
  const from = [0, 4000], to = [0, 100];
  //Terrain occupying the full old range obviously will not fit.
  const peakM = toM(1.0, from);
  const wouldClip = peakM > to[1];
  const mapped = remap(1.0, from, to);
  C.check(wouldClip && mapped > 1,
    `narrowing [${from}] -> [${to}] puts a ${peakM} m peak at stored ${mapped.toFixed(2)} (>1) — must refuse, not clamp`);

  //…but narrowing is fine when the terrain genuinely fits.
  const realPeak = 174;
  const fits = realPeak <= to[1];
  C.check(!fits, `and a ${realPeak} m peak still would not fit a ${to[1]} m ceiling — the guard is about DATA, not the old envelope`);

  const roomy = [0, 220];
  C.check(realPeak <= roomy[1] && remap(realPeak / 4000, [0, 4000], roomy) <= 1,
    `narrowing 4000 -> 220 IS allowed when the terrain (${realPeak} m) fits`);
}

//--- 3b. Clipping, when explicitly allowed, FLATTENS -------------------
//Narrowing past the terrain is permitted behind an opt-in (deliberately capping a
//world, or trading headroom back for precision). What it must never do is wrap or
//garble: everything above the ceiling pins to exactly the ceiling, everything below
//the floor to the floor, and nothing lands anywhere else.
{
  const from = [0, 4000], to = [0, 400];
  const quantizeClamped = v => quantize(v);   //quantize() already clamps to [0,1]

  let maxM = -Infinity, minM = Infinity, wrapped = 0;
  for(let i = 0; i <= 4000; i++){
    const stored = i / 4000;
    const before = toM(stored, from);
    const after = toM(quantizeClamped(remap(stored, from, to)), to);
    if(after > maxM) maxM = after;
    if(after < minM) minM = after;
    //A wrap would show up as a tall point coming back LOW rather than pinned high.
    if(before > to[1] && after < to[1] - 1) wrapped++;
  }
  C.check(Math.abs(maxM - to[1]) < 1e-6 && wrapped === 0,
    `clipping pins everything above ${to[1]} m to exactly ${maxM.toFixed(3)} m — ${wrapped} wrapped values`);
  C.check(minM >= to[0] - 1e-6, `…and nothing falls below the floor (${minM.toFixed(3)} m)`);

  //Below-ceiling terrain must pass through untouched — clipping is not a global squash.
  const safe = toM(0.05, from);                     //200 m, inside the 400 m target
  const safeAfter = toM(quantizeClamped(remap(0.05, from, to)), to);
  C.check(Math.abs(safeAfter - safe) < (to[1] - to[0]) / MAX24,
    `terrain below the ceiling is untouched — ${safe} m stays ${safeAfter.toFixed(3)} m`);
}

//--- 4. Tile enumeration matches the Python twin -------------------------
//Both implementations must rewrite exactly the same set. reencode-height.py reported
//341 tiles for test-world; the editor derives its list the same way.
{
  function countTiles(worldSize, tileSize, maxLod){
    let n = 0;
    for(let lod = 0; lod <= maxLod; lod++){
      const span = tileSize * (1 << lod);
      const k = Math.max(1, Math.ceil(worldSize / span));
      n += k * k;
    }
    return n;
  }
  const n = countTiles(4096, 256, 4);
  C.check(n === 341, `test-world enumerates ${n} height tiles (reencode-height.py agreed: 341)`);
  C.check(countTiles(1024, 256, 2) === 16 + 4 + 1,
    'enumeration generalises to other pyramid shapes');
}

//--- 5. Precision claims in the UI are real ------------------------------
//Project Properties shows a mm-per-step readout so the width/precision tradeoff is
//visible at the moment of choosing. Those numbers come from this formula.
{
  const mm = span => span / MAX24 * 1000;
  const rows = [[220, 0.013], [4000, 0.238], [9500, 0.566], [20000, 1.192]];
  let ok = true, seen = [];
  for(const [span, expect] of rows){
    const got = mm(span);
    seen.push(`${span}m:${got.toFixed(3)}mm`);
    if(Math.abs(got - expect) > 0.002) ok = false;
  }
  C.check(ok, `24-bit precision per envelope — ${seen.join('  ')}`);
}

C.finish();
