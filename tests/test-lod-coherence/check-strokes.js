//check-strokes.js — brush strokes must derive every coarse tile from the LOD-0
//journal through the shared box filter: (a) the live coarse result equals an
//independent reference (pristine + box(journal)), (b) a freshly-streamed tile
//re-composed by the journal re-apply is byte-identical to its live-painted twin
//at EVERY lod — divergence there is the hard-edges-between-regions bug — and
//(c) coarse deltas never exceed the LOD-0 peak (band-limiting; decimated sharp
//deltas were the distant triangle flicker). Covers a pointwise kernel (raise), a
//neighbourhood kernel (smooth), an aggregate kernel (flatten), and an inverted
//stroke, on tile interiors AND across tile borders.
const C = require('./common');

const ALand = C.loadRuntime();
const pristine = (wx, wz) => 0.25 + 0.2 * Math.sin(wx * 0.05) * Math.cos(wz * 0.03) + 0.001 * wx;
const world = C.makeWorld(ALand, pristine);
const reg = ALand.runtime.tools.registry;

function stroke(toolId, wx, wz, radius, strength, opts){
  const cmd = world.engine.applyStroke(Object.assign({
    tool: reg.get(toolId), field: world.field,
    worldX: wx, worldZ: wz, radius, strength
  }, opts || {}));
  return cmd;
}

//Pristine harness sanity: the synthetic pyramid starts on the disk decimation
//convention (coarse == LOD-0 at coincident positions, zero edits).
let r = C.coincidentDiff(world);
C.check(r.maxDiff < 1e-7, `pristine world coincident-coherent (${r.checked} texels)`, `maxDiff ${r.maxDiff}`);

//Live strokes: interior, tile-border-crossing, neighbourhood, aggregate, inverted.
//
//The odd-looking amplitude strengths (0.42-0.48) reproduce the edit MAGNITUDES these
//checks were written against (~1-2 m in this 100 m harness world). Brush strength is
//now log-mapped absolute metres, so the old round numbers would mean 40-60 m per dab
//here — enough to drive the [0,1] clamp, and clamping is nonlinear, which would break
//the box-filter linearity this whole guard rests on. Blend tools (smooth/flatten) read
//strength as a mix factor and keep their original values.
C.check(!!stroke('raise', 100, 100, 30, 0.469), 'raise stroke applied');
C.check(!!stroke('raise', 128, 80, 24, 0.442), 'raise stroke across the LOD-0 tile border applied');
C.check(!!stroke('smooth', 96, 110, 28, 0.9), 'smooth stroke applied');
C.check(!!stroke('flatten', 150, 150, 26, 0.7), 'flatten stroke applied');
C.check(!!stroke('raise', 70, 160, 20, 0.426, { invert: true }), 'inverted raise (lower) applied');

//LIVE: coarse tiles match the independent box-filter reference.
[[1, 0, 0], [2, 0, 0]].forEach(([lod, tx, ty]) => {
  const d = C.refBoxDiff(world, lod, tx, ty);
  C.check(d < 1e-6, `LIVE: lod${lod} tile == pristine + box(journal) [independent reference]`, `maxDiff ${d}`);
});

//Band-limiting: the coarse edit's peak never exceeds the LOD-0 peak.
{
  const ts = world.tileSize;
  function peakDelta(lod, tx, ty){
    const live = world.director.heightCache.get(world.tm.tileId(lod, tx, ty));
    const pris = world.buildTile(lod, tx, ty);
    let m = 0;
    for(let i = 0; i < live.data.length; i++) m = Math.max(m, Math.abs(live.data[i] - pris.data[i]));
    return m;
  }
  const p0 = Math.max(peakDelta(0, 0, 0), peakDelta(0, 1, 0), peakDelta(0, 0, 1), peakDelta(0, 1, 1));
  const p1 = peakDelta(1, 0, 0), p2 = peakDelta(2, 0, 0);
  C.check(p1 <= p0 + 1e-9 && p2 <= p0 + 1e-9, 'band-limiting: coarse peak <= LOD-0 peak', `lod0 ${p0.toFixed(4)} lod1 ${p1.toFixed(4)} lod2 ${p2.toFixed(4)}`);
}

//Stream-in: rebuild each tile pristine (a fresh disk decode) and run the real
//journal re-apply; it must reproduce the live tile exactly at EVERY lod.
[[0, 0, 0], [0, 1, 0], [0, 0, 1], [1, 0, 0], [2, 0, 0]].forEach(([lod, tx, ty]) => {
  const fresh = C.freshTile(world, lod, tx, ty);
  world.director._applyHeightJournalToTile(fresh);
  const d = C.tileDiff(world, fresh);
  C.check(d < 1e-6, `STREAM-IN: journal re-apply reproduces live lod${lod} tile (${tx},${ty})`, `maxDiff ${d}`);
});

//Undo must hold the equivalence too (journal patch + tile patches revert together).
const undoCmd = stroke('raise', 60, 60, 25, 0.480);
undoCmd.undo();
[[1, 0, 0], [2, 0, 0]].forEach(([lod, tx, ty]) => {
  const fresh = C.freshTile(world, lod, tx, ty);
  world.director._applyHeightJournalToTile(fresh);
  C.check(C.tileDiff(world, fresh) < 1e-6, `UNDO: stream-in matches live lod${lod} after undo`);
});

C.finish();
