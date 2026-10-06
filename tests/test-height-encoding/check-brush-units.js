//check-brush-units — brush amplitude is ABSOLUTE METRES, independent of world scale.
//
//A dab's height is authored in metres and converted to stored units with the encoding
//span alone. So the same slider position moves the same real distance in a 220 m world
//and a 20 km one, and a stroke survives a re-encode of the storage envelope unchanged.
//
//The earlier design made amplitude a fraction of the authoring range. It was internally
//consistent but tied brush feel to world scale — 0.02 meant 4.4 m in a 220 m world and
//400 m in a 20 km one, so no single setting could serve both. Metres replaced it.
const C = require('./common');

const ALand = C.loadRuntime();
const T = ALand.runtime.tools;
const FLAT = () => 0.25;

//One full-falloff dab at the brush centre, returning the height change in metres.
function dabMetres(bounds, strength, opts){
  const w = C.makeWorld(ALand, bounds, FLAT);
  const cx = 128, cz = 128;
  const before = w.director.getHeightAt(cx, cz);
  w.engine.applyStroke(Object.assign({
    tool: T.registry.get('raise'), field: w.field,
    worldX: cx, worldZ: cz, radius: 20,
    strength: strength,
    hardness: 1            //flat top, so the centre gets the full amplitude
  }, opts || {}));
  return w.director.getHeightAt(cx, cz) - before;
}

//--- 1. The log curve hits its documented endpoints ------------------------
{
  C.check(Math.abs(T.strengthToMetres(0) - 0.01) < 1e-9,
    `strength 0 -> ${T.strengthToMetres(0)} m (the fine end)`);
  C.check(Math.abs(T.strengthToMetres(1) - 500) < 1e-9,
    `strength 1 -> ${T.strengthToMetres(1)} m (the bulk end)`);
  const mid = T.strengthToMetres(0.5);
  C.check(mid > 1.5 && mid < 3,
    `strength 0.5 -> ${mid.toFixed(2)} m — the midpoint lands where sculpting actually happens`);

  //The point of the log curve: the bottom of the slider must be USABLE, not a cliff.
  //Linear mapping put every sub-metre value in the first 0.2% of travel.
  const lowQuarter = T.strengthToMetres(0.25);
  C.check(lowQuarter > 0.05 && lowQuarter < 0.5,
    `strength 0.25 -> ${lowQuarter.toFixed(3)} m — fine work gets a quarter of the slider, not a sliver`);

  //Round-trip.
  let worst = 0;
  for(let s = 0; s <= 1.0001; s += 0.05){
    const d = Math.abs(T.metresToStrength(T.strengthToMetres(s)) - s);
    if(d > worst) worst = d;
  }
  C.check(worst < 1e-12, `metresToStrength inverts strengthToMetres — max error ${worst.toExponential(2)}`);
}

//--- 2. Metres are invariant to the storage envelope -----------------------
//The headline: this is what makes the envelope a free choice and re-encode safe.
{
  const envelopes = [[0, 220], [-50, 2000], [-500, 9000], [-11000, 9000]];
  const results = envelopes.map(enc => dabMetres({ size: [256, 256], heightEncoding: enc }, 0.5));
  const want = T.strengthToMetres(0.5);

  let worst = 0;
  for(const r of results){ const d = Math.abs(r - want); if(d > worst) worst = d; }

  //Bounded by Float32 tile precision: one ULP near 0.25 stored is span*2^-24, i.e.
  //1.2 mm on the 20 km envelope. A scaling bug would miss by a FACTOR, not a ULP.
  const widest = Math.max(...envelopes.map(e => e[1] - e[0]));
  const tol = 4 * widest * Math.pow(2, -24);
  C.check(worst < tol,
    `strength 0.5 moves ${want.toFixed(2)} m across envelopes ` +
    `(${envelopes.map(e => `${e[1] - e[0]}m`).join(', ')}) — max spread ${worst.toExponential(2)} m ` +
    `(Float32 limit ${tol.toExponential(2)} m)`);
}

//--- 3. …and invariant to the AUTHORING range too -------------------------
{
  const enc = [0, 2000];
  const a = dabMetres({ size: [256, 256], heightEncoding: enc, verticalRange: [0, 100] }, 0.5);
  const b = dabMetres({ size: [256, 256], heightEncoding: enc, verticalRange: [0, 1800] }, 0.5);
  C.check(Math.abs(a - b) < 1e-9,
    `the authoring range does not touch brush amplitude — ${a.toFixed(3)} m vs ${b.toFixed(3)} m`);
}

//--- 3b. A tiny brush can't stamp a needle (2026-10-06) ----------------------
//Per-dab height is capped by MAX_DAB_SLOPE × radius: a 1 m brush at 60 % used to stamp ~36 m.
{
  const bounds = { size: [256, 256], heightEncoding: [0, 2000] };
  const tiny = dabMetres(bounds, 0.6, { radius: 1, dabGain: 3 });
  C.check(tiny <= T.MAX_DAB_SLOPE * 1 + 1e-3, `a 1 m-radius brush moves ≤ ${T.MAX_DAB_SLOPE} m per dab — ${tiny.toFixed(3)} m`);
  const big = dabMetres(bounds, 0.6, { radius: 100, dabGain: 3 });
  C.check(Math.abs(big - T.strengthToMetres(0.6) * 3) < 1e-2, `a big brush is uncapped — ${big.toFixed(2)} m`);
}

//--- 4. Strength drives amplitude monotonically ---------------------------
{
  const bounds = { size: [256, 256], heightEncoding: [0, 2000] };
  const samples = [0.1, 0.3, 0.5, 0.7].map(s => ({ s, m: dabMetres(bounds, s) }));
  let monotonic = true;
  for(let i = 1; i < samples.length; i++) if(!(samples[i].m > samples[i - 1].m)) monotonic = false;
  C.check(monotonic,
    `amplitude rises with strength — ${samples.map(x => `${x.s}:${x.m.toFixed(2)}m`).join('  ')}`);

  //Each sample must match the curve, i.e. the engine is not applying strength twice.
  let worst = 0;
  //(dabMetres = strengthToMetres, capped by MAX_DAB_SLOPE × radius — radius 20 here.)
  for(const x of samples){ const d = Math.abs(x.m - T.dabMetres(x.s, 1, 20)); if(d > worst) worst = d; }
  C.check(worst < 1e-3,
    `dab height equals dabMetres(strength) — max error ${worst.toExponential(2)} m ` +
    `(a double-applied slider would show up here)`);
}

//--- 5. Layer opacity scales amplitude LINEARLY ---------------------------
//Not by sliding the slider along the log curve, which would make opacity 0.5 mean
//sqrt rather than half.
{
  const bounds = { size: [256, 256], heightEncoding: [0, 2000] };
  const full = dabMetres(bounds, 0.5);
  const half = dabMetres(bounds, 0.5, { opacity: 0.5 });
  //1e-3 not 1e-6: both readings are Float32-quantized tile values, so the ratio
  //carries a few ULP. Confusing opacity with a log-curve shift would give ~0.707.
  C.check(Math.abs(half / full - 0.5) < 1e-3,
    `opacity 0.5 halves the dab — ${full.toFixed(3)} m -> ${half.toFixed(3)} m (ratio ${(half / full).toFixed(4)})`);
}

//--- 6. erode's talus is physical, not a brush amplitude ------------------
//It must convert through encSpan and stay put when the slider moves.
{
  const bounds = { size: [256, 256], heightEncoding: [0, 2000] };
  const w = C.makeWorld(ALand, bounds, FLAT);
  let seenTalus = null, seenSpan = null;
  const erode = T.registry.get('erode');
  if(erode){
    const orig = erode.value;
    erode.value = function(ctx){ seenTalus = ctx.params.talusM; seenSpan = ctx.encSpan; return orig(ctx); };
    w.engine.applyStroke({ tool: erode, field: w.field, worldX: 128, worldZ: 128, radius: 20, strength: 0.9 });
    erode.value = orig;
    C.check(seenTalus === 0.5 && seenSpan === 2000,
      `erode sees talusM in metres (${seenTalus} m) and encSpan (${seenSpan} m) — a strength-independent threshold`);
  } else {
    C.check(false, 'erode kernel not registered — check common.js FILES');
  }
}

C.finish();
