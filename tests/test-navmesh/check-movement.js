//check-movement — the material movement table + resolve chain + the body-scaling laws.
//  1. TABLE completeness and physical sanity (every field on every row, μk ≤ μs, maxSink ≥ sink)
//  2. resolveMovement override chain: override > surfaceType > default, partial overrides,
//     clamping, unknown-type animTag passthrough
//  3. sinkFor: ground-pressure scaling (kid vs. big man), maxSink clamp
//  4. traction/slideAccelG laws at exact angles (rest at atan μs, slide beyond atan μk)
//  5. blend: weighted scalars + dominant animTag
//  6. schema accepts/rejects movement blocks
const { loadALand, assert, near, finish } = require('./common');

const ALand = loadALand([
  'src/js/core/version.js',
  'src/js/core/movement.js',
  'src/js/core/schema.js'
]);
const MV = ALand.core.movement;

//--- 1: table shape --------------------------------------------------------------------
const FIELDS = ['staticFriction', 'kineticFriction', 'sinkDepthM', 'maxSinkM', 'drag',
                'suction', 'restitution', 'squish', 'reboundTimeS', 'wetnessRate',
                'soilingRate', 'animTag'];
assert(MV.SURFACE_TYPES[MV.SURFACE_TYPES.length - 1] === 'default', 'default is last in SURFACE_TYPES');
MV.SURFACE_TYPES.forEach(t => {
  const row = MV.TABLE[t];
  assert(!!row, 'TABLE has row for ' + t);
  if(!row) return;
  FIELDS.forEach(f => assert(row[f] !== undefined, t + ' has ' + f));
  assert(row.kineticFriction <= row.staticFriction, t + ': μk ≤ μs');
  assert(row.maxSinkM >= row.sinkDepthM, t + ': maxSink ≥ sink');
  assert(row.animTag === t, t + ': animTag defaults to the row name');
});
assert(Object.keys(MV.TABLE).every(t => MV.SURFACE_TYPES.includes(t)), 'no orphan TABLE rows');
//The movement-only rows exist (superset of acoustics).
['mud', 'ice', 'gravel', 'leaves'].forEach(t => assert(!!MV.TABLE[t], 'superset row ' + t + ' exists'));
//dry leaf litter is its own ground, not `foliage` (plants): its foley tag is its own name
assert(MV.TABLE.leaves.animTag === 'leaves' && MV.SURFACE_TYPES.indexOf('leaves') >= 0, 'leaves: a ground surface with its own foley tag');

//--- 2: resolve chain ------------------------------------------------------------------
{
  const base = MV.resolveMovement({ surfaceType: 'mud' });
  near(base.staticFriction, MV.TABLE.mud.staticFriction, 0, 'surfaceType picks the row');
  const def = MV.resolveMovement({});
  near(def.staticFriction, MV.TABLE['default'].staticFriction, 0, 'no type → default row');
  const part = MV.resolveMovement({ surfaceType: 'mud', movement: { drag: 0.1 } });
  near(part.drag, 0.1, 0, 'partial override wins for its field');
  near(part.suction, MV.TABLE.mud.suction, 0, 'partial override keeps the rest of the row');
  assert(part !== MV.TABLE.mud && base !== MV.TABLE.mud, 'resolve returns fresh objects');
  const clamped = MV.resolveMovement({ movement: { staticFriction: 99, soilingRate: -5 } });
  near(clamped.staticFriction, 3, 0, 'friction clamps to 3');
  near(clamped.soilingRate, -1, 0, 'soilingRate clamps to -1 (cleaning floor)');
  //μk forced under μs even when an override breaks physics.
  const mk = MV.resolveMovement({ surfaceType: 'rock', movement: { kineticFriction: 2.5 } });
  assert(mk.kineticFriction <= mk.staticFriction, 'override cannot leave μk > μs');
  const unk = MV.resolveMovement({ surfaceType: 'lava' });
  near(unk.staticFriction, MV.TABLE['default'].staticFriction, 0, 'unknown type → default numbers');
  assert(unk.animTag === 'lava', 'unknown type still names its own foley tag');
}

//--- 3: sinkFor body scaling -----------------------------------------------------------
{
  const mud = MV.TABLE.mud;
  const kid = { massKg: 32, heightM: 1.30, footAreaM2: 0.013 };
  const man = { massKg: 136, heightM: 1.90, footAreaM2: 0.026 };
  const sKid = MV.sinkFor(mud, kid), sMan = MV.sinkFor(mud, man), sRef = MV.sinkFor(mud);
  near(sRef, mud.sinkDepthM, 1e-9, 'reference profile sinks exactly the table depth');
  assert(sMan > sKid, 'heavier body sinks deeper');
  //Both scale by ground pressure = mass/footArea (until the clamp).
  const pKid = kid.massKg / kid.footAreaM2, pMan = man.massKg / man.footAreaM2;
  if(sMan < mud.maxSinkM) near(sMan / sKid, pMan / pKid, 1e-6, 'sink scales by ground pressure');
  //Clamp: a boulder-mass profile bottoms out.
  near(MV.sinkFor(mud, { massKg: 5000, footAreaM2: 0.02 }), mud.maxSinkM, 1e-9, 'maxSink clamps');
  //Speed derating monotone in sink.
  assert(MV.speedFactor(mud, 0.3) < MV.speedFactor(mud, 0.1), 'more sink = slower');
  near(MV.speedFactor(mud, 0), 1, 1e-9, 'no sink = full speed');
  //Swim threshold scales with height.
  near(MV.swimDepthFor(kid), 0.55 * 1.30, 1e-9, 'kid swims at chest depth');
  assert(MV.swimDepthFor(man) > MV.swimDepthFor(kid), 'taller wades deeper');
}

//--- 4: the traction/slide laws --------------------------------------------------------
{
  near(MV.traction(0, 0.85), 1, 1e-9, 'flat ground = full traction');
  near(MV.traction(0.85, 0.85), 0, 1e-9, 'traction hits 0 exactly at the friction angle');
  near(MV.traction(2, 0.85), 0, 0, 'beyond the friction angle stays 0');
  assert(MV.traction(0.4, 0.85) > MV.traction(0.6, 0.85), 'traction monotone in slope');
  near(MV.slideAccelG(0.3, 0.45), 0, 0, 'below atan μk a slide rests');
  const t45 = Math.tan(45 * Math.PI / 180);
  //45° ice: a = sin45 − 0.05·cos45 ≈ 0.672 g. 45° rock: sin45 − 0.75·cos45 ≈ 0.177 g.
  near(MV.slideAccelG(t45, MV.TABLE.ice.kineticFriction), Math.SQRT1_2 * (1 - 0.05), 1e-6, '45° ice slides hard');
  assert(MV.slideAccelG(t45, MV.TABLE.rock.kineticFriction) < MV.slideAccelG(t45, MV.TABLE.ice.kineticFriction),
    'rock brakes a 45° slide far more than ice');
  near(MV.frictionAngle(1), Math.PI / 4, 1e-9, 'μ=1 rests up to 45°');
}

//--- 5: blend --------------------------------------------------------------------------
{
  const a = MV.resolveMovement({ surfaceType: 'rock' });
  const b = MV.resolveMovement({ surfaceType: 'mud' });
  const m = MV.blend([a, b], [1, 3]);
  near(m.staticFriction, (a.staticFriction * 1 + b.staticFriction * 3) / 4, 1e-9, 'scalars blend by weight');
  assert(m.animTag === 'mud', 'animTag is the dominant material, never averaged');
  assert(MV.blend([a], [1]) === a, 'single-entry blend passes through');
}

//--- 6: schema -------------------------------------------------------------------------
{
  const mkMap = (movement) => ({
    version: '0.1.0', bounds: { size: [100, 100] },
    sources: { height: { type: 'png', url: 'h/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 2 } },
    materials: [{ name: 'm', albedo: 'a.png', normal: 'n.png', orm: 'o.png', movement }],
    layers: []
  });
  assert(ALand.core.validateMap(mkMap(undefined)).valid, 'movement is optional');
  assert(ALand.core.validateMap(mkMap({ staticFriction: 0.5, sinkDepthM: 0.2, animTag: 'mud' })).valid,
    'valid movement block accepted');
  assert(!ALand.core.validateMap(mkMap('mud')).valid, 'non-object movement rejected');
  assert(!ALand.core.validateMap(mkMap({ drag: 2 })).valid, 'out-of-range drag rejected');
  assert(!ALand.core.validateMap(mkMap({ soilingRate: -2 })).valid, 'soilingRate < -1 rejected');
  assert(ALand.core.validateMap(mkMap({ soilingRate: -0.2 })).valid, 'negative (cleaning) soilingRate accepted');
  assert(!ALand.core.validateMap(mkMap({ animTag: 7 })).valid, 'non-string animTag rejected');
}

finish('check-movement');
