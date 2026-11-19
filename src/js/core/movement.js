//core/movement — surface MOVEMENT properties for the navmesh/avatar side.
//
//A-land materials are painted for LOOKS (albedo/normal/orm) and already carry ACOUSTIC
//properties for the sound bake (core/acoustics.js). This is the third face of the same
//surface: what it does to a BODY moving over it. The navmesh bake derives its traction/
//slide/sink fields from this table; the runtime query API resolves it live for un-baked
//tiles; the avatar contract (a-loveable-avatar/docs/a-land-avatar-contract.md) freezes
//the laws below verbatim. A future object-physics pass reads the SAME table — mud slows
//a rolling barrel and a running kid by the same law.
//
//The table keys off the SAME `surfaceType` tag acoustics uses (it is also the foley tag
//echo-engine pairs footstep sounds with). It is a SUPERSET of acoustics.SURFACE_TYPES:
//extra rows here ('mud','ice','gravel') are legal because acoustics.resolve() falls back
//to 'default' for unknown types — no echo-engine lockstep break.
//
//Per-row fields (quasi-physical; the wire format, all fields present in every row):
//  staticFriction  μs. A slope is restful up to angle atan(μs); traction fades to 0 there.
//  kineticFriction μk < μs. Decelerates a slide; slopes steeper than atan(μk) accelerate.
//  sinkDepthM      how deep the REFERENCE avatar's foot sinks (m). Scaled by ground
//                  pressure for other bodies — see sinkFor().
//  maxSinkM        clamp on sinkFor (a bog bottoms out; snow packs).
//  drag            [0,1] viscous speed loss per sink: vEff = v / (1 + drag·sink/0.1).
//  suction         [0,1] foot-LIFT penalty (mud squelch) — a cadence/animation input for the
//                  avatar side to read.
//  restitution     [0,1] impact bounce on landing (rock rings, mud splats).
//  squish          [0,1] plastic fraction of deformation — what STAYS as a print.
//  reboundTimeS    print relaxation constant (exp decay). 0 = instant recovery (rigid),
//                  snow/mud near-permanent within a session.
//  wetnessRate     avatar wetness accrual per second of contact [0,1].
//  soilingRate     avatar dirt accrual per second [-1,1] — NEGATIVE cleans (water washes,
//                  grass wipes a little mud off).
//  animTag         gait/foley set tag for the avatar (defaults to the surfaceType name).
//
//The table is ADDITIVE — append surface types, never renumber.

ALand.core = ALand.core || {};

ALand.core.movement = {

  VERSION: 1,

  TABLE: {
    //            μs     μk    sinkM  maxM   drag  suct  rest  squish rebound  wet    soil   tag
    rock:    _mv(0.95, 0.75, 0.000, 0.00, 0.0, 0.0, 0.35, 0.00,    0, 0.00,  0.00, 'rock'),
    stone:   _mv(0.90, 0.70, 0.000, 0.00, 0.0, 0.0, 0.40, 0.00,    0, 0.00,  0.00, 'stone'),
    //sand: 3 cm for the reference adult, as ordinary dry beach sand takes a footprint (1-3 cm). It
    //was 8 cm, a soft dune's, and every visitor left a trench (David, 2026-11-19); a world with
    //real dunes says so per material (movement.sinkDepthM).
    sand:    _mv(0.60, 0.50, 0.030, 0.075, 0.5, 0.1, 0.05, 0.80,  300, 0.01,  0.15, 'sand'),
    soil:    _mv(0.80, 0.60, 0.030, 0.10, 0.2, 0.1, 0.10, 0.50,  120, 0.05,  0.10, 'soil'),
    grass:   _mv(0.85, 0.65, 0.015, 0.05, 0.1, 0.0, 0.15, 0.30,   20, 0.02, -0.02, 'grass'),
    moss:    _mv(0.65, 0.50, 0.060, 0.15, 0.3, 0.2, 0.05, 0.60,   60, 0.10,  0.05, 'moss'),
    snow:    _mv(0.45, 0.30, 0.300, 0.80, 0.6, 0.2, 0.05, 0.98, 3600, 0.15,  0.02, 'snow'),
    wood:    _mv(0.70, 0.55, 0.000, 0.00, 0.0, 0.0, 0.45, 0.00,    0, 0.00,  0.00, 'wood'),
    foliage: _mv(0.60, 0.45, 0.050, 0.15, 0.2, 0.0, 0.10, 0.30,   10, 0.05,  0.02, 'foliage'),
    //Painted water-surface material: you cannot STAND on it (μ≈0) — but zone classification
    //(wade/swim) comes from actual water depth, not this row. Washes dirt off.
    water:   _mv(0.10, 0.05, 0.000, 0.00, 1.0, 0.0, 0.00, 0.00,    0, 1.00, -0.20, 'water'),
    mud:     _mv(0.55, 0.45, 0.220, 0.60, 0.9, 0.8, 0.02, 0.95,  900, 0.30,  0.50, 'mud'),
    ice:     _mv(0.12, 0.05, 0.005, 0.02, 0.0, 0.0, 0.30, 0.10,   30, 0.05,  0.00, 'ice'),
    gravel:  _mv(0.75, 0.60, 0.020, 0.06, 0.2, 0.0, 0.10, 0.40,   60, 0.01,  0.05, 'gravel'),
    //Dry LEAF LITTER on the ground: the crunchy autumn floor. Not `foliage`, which in a-land means PLANTS (the
    //canopy acoustics between needleleaf and broadleaf, the light-dappling occluder): a forest floor had no tag of
    //its own (David, 2026-11-09). A loose, slightly slippery layer the foot presses a little into; dry, so it
    //barely wets or soils. Its foley tag is its own name: echo-engine's footstep synth plays `leaves` as dry leaves
    //snapping over a paper-on-paper rustle. Acoustics has no row for it yet and falls back to 'default'.
    leaves:  _mv(0.65, 0.50, 0.020, 0.06, 0.1, 0.0, 0.08, 0.35,   15, 0.01,  0.03, 'leaves'),
    'default': _mv(0.75, 0.55, 0.010, 0.05, 0.2, 0.1, 0.15, 0.30,  30, 0.02,  0.02, 'default')
  },

  //Ordered list for editor dropdowns; acoustics order first (shared tags), the
  //movement-only rows after, 'default' last (the fallback / "unset" choice).
  SURFACE_TYPES: ['rock', 'stone', 'sand', 'soil', 'grass', 'moss', 'snow', 'wood',
                  'foliage', 'water', 'mud', 'ice', 'gravel', 'leaves', 'default'],

  //The reference body every baked field is expressed against. Runtime queries rescale
  //to the caller's AvatarProfile (same shape as this object) — see the contract doc.
  REFERENCE: { massKg: 75, heightM: 1.75, footAreaM2: 0.021, footLenM: 0.26,
               footWidthM: 0.10, stepUpM: 0.45, capsuleRadiusM: 0.30 },
  //75 kg on one 210 cm² foot ≈ 35 kPa. sinkDepthM in the table is the sink AT this
  //pressure — computed from REFERENCE (never hardcoded) so the reference body's sink
  //round-trips to exactly the table value.
  REFERENCE_PRESSURE_PA: (75 * 9.81) / 0.021,

  //Resolve a material definition (map.json materials[i]) to its full movement struct.
  //Priority: explicit per-material `movement` override (partial ok, per-field) →
  //`surfaceType` row → 'default'. Always returns a fresh complete object.
  resolveMovement: function(material){
    material = material || {};
    var base = this.TABLE[material.surfaceType] || this.TABLE['default'];
    var o = (material.movement && typeof material.movement === 'object') ? material.movement : null;
    var out = {};
    for(var k in base){ if(base.hasOwnProperty(k)) out[k] = base[k]; }
    if(!this.TABLE[material.surfaceType] && typeof material.surfaceType === 'string'){
      out.animTag = material.surfaceType; //unknown type still names its own foley set
    }
    if(o){
      if(o.staticFriction  != null) out.staticFriction  = _mvClamp(o.staticFriction, 0, 3);
      if(o.kineticFriction != null) out.kineticFriction = _mvClamp(o.kineticFriction, 0, 3);
      if(o.sinkDepthM      != null) out.sinkDepthM      = _mvClamp(o.sinkDepthM, 0, 5);
      if(o.maxSinkM        != null) out.maxSinkM        = _mvClamp(o.maxSinkM, 0, 5);
      if(o.drag            != null) out.drag            = _mvClamp(o.drag, 0, 1);
      if(o.suction         != null) out.suction         = _mvClamp(o.suction, 0, 1);
      if(o.restitution     != null) out.restitution     = _mvClamp(o.restitution, 0, 1);
      if(o.squish          != null) out.squish          = _mvClamp(o.squish, 0, 1);
      if(o.reboundTimeS    != null) out.reboundTimeS    = Math.max(0, +o.reboundTimeS || 0);
      if(o.wetnessRate     != null) out.wetnessRate     = _mvClamp(o.wetnessRate, 0, 1);
      if(o.soilingRate     != null) out.soilingRate     = _mvClamp(o.soilingRate, -1, 1);
      if(typeof o.animTag === 'string' && o.animTag) out.animTag = o.animTag;
    }
    //Physical sanity the laws depend on: a slide must never re-stick uphill of rest.
    if(out.kineticFriction > out.staticFriction) out.kineticFriction = out.staticFriction;
    if(out.maxSinkM < out.sinkDepthM) out.maxSinkM = out.sinkDepthM;
    return out;
  },

  //Blend N resolved movement structs by weight (the material mask at a point). Scalars
  //blend linearly; animTag is the dominant (max-weight) contributor's — an enum, never
  //averaged. weights need not be normalised.
  blend: function(movs, weights){
    if(!movs || !movs.length) return null;
    if(movs.length === 1) return movs[0];
    var sum = 0, i, k;
    for(i = 0; i < weights.length; i++) sum += weights[i];
    if(!(sum > 0)) return movs[0];
    var out = {}, best = 0;
    for(k in movs[0]){ if(movs[0].hasOwnProperty(k) && k !== 'animTag') out[k] = 0; }
    for(i = 0; i < movs.length; i++){
      var w = weights[i] / sum;
      for(k in out){ if(out.hasOwnProperty(k)) out[k] += movs[i][k] * w; }
      if(weights[i] > weights[best]) best = i;
    }
    out.animTag = movs[best].animTag;
    return out;
  },

  //── The laws ──────────────────────────────────────────────────────────────────────
  //One implementation, three consumers: NavmeshBake (baked field), the runtime queries
  //(live derivation for missing tiles — must agree byte-for-byte with the bake), and
  //the contract doc (quotes these formulas verbatim).

  //Slope angle at which a body at rest starts to slide.
  frictionAngle: function(mu){ return Math.atan(mu); },

  //Traction in [0,1]: 1 on the flat, 0 at the friction angle and beyond.
  //tanTheta = |∇h| (slope as rise/run).
  traction: function(tanTheta, muS){
    if(!(muS > 0)) return 0;
    var t = 1 - tanTheta / muS;
    return t > 1 ? 1 : (t > 0 ? t : 0);
  },

  //Net downhill slide acceleration in g units, [0,1]-clamped: g·(sinθ − μk·cosθ).
  //0 means a slide comes to rest here (the emergent out-of-bounds recovery).
  slideAccelG: function(tanTheta, muK){
    var c = 1 / Math.sqrt(1 + tanTheta * tanTheta); //cosθ
    var s = tanTheta * c;                            //sinθ
    var a = s - muK * c;
    return a > 1 ? 1 : (a > 0 ? a : 0);
  },

  //Foot sink for a body: table depth is at REFERENCE_PRESSURE_PA; other bodies scale by
  //their ground pressure, clamped by the material's bottom.
  sinkFor: function(mov, profile){
    profile = profile || this.REFERENCE;
    var area = profile.footAreaM2 > 0 ? profile.footAreaM2 : this.REFERENCE.footAreaM2;
    var pressure = (profile.massKg * 9.81) / area;
    var sink = mov.sinkDepthM * (pressure / this.REFERENCE_PRESSURE_PA);
    return sink < mov.maxSinkM ? sink : mov.maxSinkM;
  },

  //Speed derating from sink + drag (the wading-through-mud law).
  speedFactor: function(mov, sinkM){
    return 1 / (1 + mov.drag * (sinkM / 0.1));
  },

  //Wade/swim threshold: chest-deep is where walking stops working.
  swimDepthFor: function(profile){
    profile = profile || this.REFERENCE;
    return 0.55 * profile.heightM;
  },

  //The slide REGIME — how losing the slope FEELS (a-land-avatar-contract §4). BLOCKED
  //is the hard cutoff (can't enter); this classifies what happens where you CAN be:
  //  'none'    nothing pulls — a body at rest stays
  //  'slide'   feet-first controllable slip (some steering authority left)
  //  'tumble'  past ~50°: too steep to stay on your feet — uncontrolled roll
  //  'fall'    past ~75°: effectively a cliff face — ballistic, not surface-bound
  //Slope comes from the LIVE normal at query time (tiles store no angle; the live
  //normal is the contract's authority for slide direction and steepness alike).
  TUMBLE_TAN: Math.tan(50 * Math.PI / 180),
  FALL_TAN: Math.tan(75 * Math.PI / 180),
  slideKindFor: function(tanTheta, slideMag){
    if(tanTheta > this.FALL_TAN) return 'fall';
    if(tanTheta > this.TUMBLE_TAN) return 'tumble';
    return slideMag > 0.01 ? 'slide' : 'none';
  }
};

//Row builder — positional so the table above stays a readable matrix.
function _mv(muS, muK, sinkM, maxM, drag, suct, rest, squish, rebound, wet, soil, tag){
  return { staticFriction: muS, kineticFriction: muK, sinkDepthM: sinkM, maxSinkM: maxM,
           drag: drag, suction: suct, restitution: rest, squish: squish,
           reboundTimeS: rebound, wetnessRate: wet, soilingRate: soil, animTag: tag };
}

function _mvClamp(v, lo, hi){ v = +v; if(!(v >= lo)) return lo; return v > hi ? hi : v; }
