//check-states — stairs terracing + span-aware kit layout: steep spans quantize into
//treads (risers ≤ Step Rise, flats between), stair bits lay one-per-tread stretched,
//bridge bits stretch to their span with abutment caps, and states with no bits of
//their own fall back to the surface kit.
const { loadSolver, ramp, gully, mulberry32, assert, approx } = require('./common');

const PS = loadSolver();

function line(z0, z1){ return [{ x: 0, y: 0, z: z0 }, { x: 0, y: 0, z: (z0 + z1) / 2 }, { x: 0, y: 0, z: z1 }]; }

//--- stairs terracing -----------------------------------------------------------
{
  //stepM must resolve the tread: 0.2 m risers on a 35% slope give 0.57 m treads, so
  //sample every 0.25 m. (At the default 2 m spacing sub-sample treads degrade
  //gracefully back into the ramp — that's by design, the mesh kit carries fine steps.)
  const sv = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: ramp(0.35),
                        params: { maxGradePct: 8, stairsGradePct: 20, stepRiseM: 0.2, maxCutFillM: 3, stepM: 0.25 } });
  const st = sv.spans.find(sp => sp.state === 'stairs');
  assert(!!st, '35% ramp classifies a stairs span');
  //Inside the span, successive samples either hold a tread (Δ≈0) or jump ≤ one riser.
  let flats = 0, risers = 0, tooBig = 0;
  for(let i = 1; i < sv.n; i++){
    if(sv.s[i] < st.s0 + 1 || sv.s[i] > st.s1 - 1) continue;
    const d = Math.abs(sv.y[i] - sv.y[i - 1]);
    if(d < 1e-4) flats++;
    else if(d <= 0.2 + 1e-3) risers++;
    else tooBig++;
  }
  assert(flats > 0 && risers > 0, `terraced: ${flats} flat samples, ${risers} risers`);
  assert(tooBig === 0, 'no jump exceeds the step rise');
}

//--- span-aware layout ----------------------------------------------------------
{
  //Deep gully → bridge span (bridges are opt-in; the editor only turns them on for a
  //route whose kit HAS deck bits, which is exactly the case being laid out here).
  //Kits: 2 m surface slabs, 4 m bridge decks + 1 m abutments.
  const sv = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: gully(100, 30, 12),
                        params: { maxGradePct: 8, bridgeClearM: 2.5, autoBridge: true } });
  const br = sv.spans.find(sp => sp.state === 'bridge');
  assert(!!br, 'layout terrain classifies a bridge span');
  const kits = {
    surface: { repeat: [{ key: 'slab', lenM: 2, weight: 1 }] },
    bridge:  { repeat: [{ key: 'deck', lenM: 4, weight: 1 }],
               start: { key: 'abutA', lenM: 1 }, end: { key: 'abutB', lenM: 1 } }
  };
  const places = PS.layoutKit(sv, kits, { gapM: 0, rand: mulberry32(5) });
  const decks = places.filter(p => p.key === 'deck');
  const slabs = places.filter(p => p.key === 'slab');
  assert(decks.length > 0 && slabs.length > 0, `mixed layout (${slabs.length} slabs, ${decks.length} decks)`);
  assert(places.some(p => p.key === 'abutA') && places.some(p => p.key === 'abutB'), 'abutment caps placed');
  assert(decks.every(p => p.s > br.s0 && p.s < br.s1), 'decks stay inside the bridge span');
  assert(slabs.every(p => p.s < br.s0 || p.s > br.s1), 'slabs stay outside the bridge span');
  //Deck stretch: uniform scaleZ, and the scaled run covers the deck region (span minus abutments).
  const f = decks[0].scaleZ;
  assert(decks.every(p => approx(p.scaleZ, f, 1e-6)), 'deck stretch factor is uniform');
  const covered = decks.length * 4 * f;
  assert(approx(covered, (br.s1 - br.s0) - 2, 0.05), `stretched decks fill the span (${covered.toFixed(2)} m of ${(br.s1 - br.s0 - 2).toFixed(2)})`);

  //No bridge bits → the surface kit falls back across the span (route never goes bare).
  const fallback = PS.layoutKit(sv, { surface: { repeat: [{ key: 'slab', lenM: 2, weight: 1 }] } },
                                { gapM: 0, rand: mulberry32(5) });
  assert(fallback.some(p => p.s > br.s0 && p.s < br.s1), 'surface kit falls back over the bridge span');
}

//--- stairs layout: one stretched piece per tread --------------------------------
{
  const sv = PS.solve({ points: line(0, 100), curve: 'line', sampleHeight: ramp(0.35),
                        params: { maxGradePct: 8, stairsGradePct: 20, stepRiseM: 0.2, maxCutFillM: 3 } });
  const st = sv.spans.find(sp => sp.state === 'stairs');
  assert(!!st, 'stairs layout terrain classifies');
  const kits = {
    surface: { repeat: [{ key: 'slab', lenM: 2, weight: 1 }] },
    stairs:  { repeat: [{ key: 'step', lenM: 1.5, weight: 1 }] }
  };
  const places = PS.layoutKit(sv, kits, { gapM: 0, rand: mulberry32(9) });
  const steps = places.filter(p => p.key === 'step');
  const rise = Math.abs(35) / 100 * 0; //(documentation only — nSteps derives inside)
  assert(steps.length > 2, `stair span lays ${steps.length} step pieces`);
  const treadLen = (st.s1 - st.s0) / steps.length;
  assert(steps.every(p => approx(p.scaleZ, treadLen / 1.5, 0.05)), 'each step stretches to the tread length');
  //Legacy single-kit shape still works (surface everywhere).
  const legacy = PS.layoutKit(sv, { repeat: [{ key: 'slab', lenM: 2, weight: 1 }] }, { gapM: 0, rand: mulberry32(3) });
  assert(legacy.length > 10 && legacy.every(p => p.key === 'slab'), 'legacy kit shape lays surface pieces');
}

console.log(process.exitCode ? 'check-states: FAILURES' : 'check-states: all ok');
