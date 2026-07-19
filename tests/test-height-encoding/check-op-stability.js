//check-op-stability — stroke ops are ENVELOPE-INVARIANT, so re-encoding the storage
//envelope needs no op migration at all.
//
//The compositor rebuilds terrain by replaying ops over the pristine base, so anything
//that changes how a stroke is scaled silently rewrites history. Because amplitude is
//authored in metres and converted with the CURRENT encoding span at replay time, a
//stroke means the same real distance under any envelope — and a re-encode (which
//rescales the base tiles to preserve metres) leaves replay results in metres unchanged.
//
//That is the property that makes the envelope safely settable after creation.
const C = require('./common');

const ALand = C.loadRuntime();
const terrain = (wx, wz) => 0.3 + 0.15 * Math.sin(wx / 30) + 0.1 * Math.cos(wz / 45);

//A fixed, varied op log: several tools, overlapping dabs, both signs.
//
//Amplitude strengths are kept MODEST (0.5-0.6 = 2-7 m/dab) on purpose. The log curve
//reaches 500 m/dab at strength 1.0, which a 220 m envelope physically cannot hold —
//the [0,1] clamp would bite in the small world and not the large one, and the check
//would be measuring saturation rather than envelope invariance. Blend tools
//(smooth/flatten) read strength as a mix factor, so theirs can sit anywhere in [0,1].
const OPS = [
  { toolId: 'raise',   worldX:  70, worldZ:  70, radius: 24, strength: 0.55, invert: false },
  { toolId: 'raise',   worldX:  84, worldZ:  76, radius: 18, strength: 0.60, invert: false },
  { toolId: 'lower',   worldX: 150, worldZ: 110, radius: 30, strength: 0.55, invert: false },
  { toolId: 'smooth',  worldX:  78, worldZ:  72, radius: 22, strength: 0.90, invert: false },
  { toolId: 'flatten', worldX: 120, worldZ: 160, radius: 26, strength: 0.70, invert: false },
  { toolId: 'raise',   worldX: 120, worldZ: 160, radius: 20, strength: 0.50, invert: true  },
];

//Replay the log into a fresh world and return every tile's data, concatenated.
function replay(bounds, opacity){
  const w = C.makeWorld(ALand, bounds, terrain);
  for(const op of OPS){
    const tool = ALand.runtime.tools.registry.get(op.toolId);
    if(!tool) throw new Error(`kernel "${op.toolId}" not registered — check common.js FILES`);
    const opts = {
      tool, field: w.field,
      worldX: op.worldX, worldZ: op.worldZ,
      radius: op.radius, strength: op.strength, invert: op.invert,
      hardness: 0.5
    };
    if(opacity !== undefined) opts.opacity = opacity;
    w.engine.applyStroke(opts);
  }
  const ids = [...w.map.keys()].sort((a, b) => a - b);
  return ids.map(id => w.map.get(id).tile.data);
}

function maxDiff(a, b){
  let worst = 0, n = 0;
  for(let t = 0; t < a.length; t++){
    for(let i = 0; i < a[t].length; i++){
      const d = Math.abs(a[t][i] - b[t][i]);
      if(d > worst) worst = d;
      n++;
    }
  }
  return { worst, n };
}

//--- 1. The SAME op log under different envelopes = the same METRES --------
//This is the headline. The stored bytes necessarily differ (different denominators),
//but the terrain they describe must be the same real shape — which is exactly what
//lets the envelope be re-chosen after a world already has edits in it.
{
  //Base is FLAT here so the pristine terrain is envelope-independent in metres too,
  //isolating the strokes' contribution as the thing under test.
  const flat = () => 0.25;
  const encs = [[0, 220], [-50, 2000], [-500, 9000]];

  const inMetres = encs.map(enc => {
    const bounds = { size: [256, 256], heightEncoding: enc };
    //Rescale the flat base so every world starts at the SAME metre height (25 m),
    //which is what a real re-encode does to the tiles.
    const startM = 55;                       //0.25 of the [0,220] world
    const stored = (startM - enc[0]) / (enc[1] - enc[0]);
    const w = C.makeWorld(ALand, bounds, () => stored);
    for(const op of OPS){
      w.engine.applyStroke({
        tool: ALand.runtime.tools.registry.get(op.toolId), field: w.field,
        worldX: op.worldX, worldZ: op.worldZ, radius: op.radius,
        strength: op.strength, invert: op.invert, hardness: 0.5
      });
    }
    //Sample the RESULT in metres.
    return C.samplePoints(256, 200).map(([x, z]) => w.director.getHeightAt(x, z));
  });

  let worst = 0;
  for(let k = 1; k < inMetres.length; k++){
    for(let i = 0; i < inMetres[0].length; i++){
      const d = Math.abs(inMetres[k][i] - inMetres[0][i]);
      if(d > worst) worst = d;
    }
  }
  //Bounded by Float32 tile precision on the widest envelope.
  const tol = 4 * 9500 * Math.pow(2, -24);
  C.check(worst < tol,
    `one op log replays to the same METRES across envelopes ` +
    `(${encs.map(e => `${e[1] - e[0]}m`).join(', ')}) — max drift ${worst.toExponential(2)} m ` +
    `(Float32 limit ${tol.toExponential(2)} m)`);
}

//--- 2. Layer opacity still scales the whole log --------------------------
{
  const bounds = { size: [256, 256], heightEncoding: [0, 2000] };
  const full = replay(bounds);
  const dim  = replay(bounds, 0.5);
  const { worst } = maxDiff(full, dim);
  C.check(worst > 1e-4, `layer opacity changes the replayed result — max diff ${worst.toExponential(2)}`);
}

//--- 3. Replay is deterministic -------------------------------------------
//Guards the comparison itself: if replay were nondeterministic, checks 1-2 would be
//measuring noise rather than the invariant.
{
  const bounds = { size: [256, 256], heightEncoding: [-50, 2000], verticalRange: [-50, 220] };
  const { worst } = maxDiff(replay(bounds), replay(bounds));
  C.check(worst === 0, `replay is deterministic — max diff ${worst.toExponential(2)}`);
}

//--- 4. …and the ops DID do something -------------------------------------
//Without this, checks 1-3 would pass on a log that no-ops (identical because empty).
{
  const bounds = { size: [256, 256], heightEncoding: [-50, 2000], verticalRange: [-50, 2000] };
  const painted = replay(bounds);
  const w = C.makeWorld(ALand, bounds, terrain);
  const ids = [...w.map.keys()].sort((a, b) => a - b);
  const pristine = ids.map(id => w.map.get(id).tile.data);
  const { worst } = maxDiff(painted, pristine);
  C.check(worst > 1e-3, `the op log actually modifies the terrain — max change ${worst.toExponential(2)} stored units`);
}

C.finish();
