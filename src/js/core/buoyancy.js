//core/buoyancy — what an object's "Is buoyant" setting MEANS, in one place.
//
//THE RUNTIME IS a-water's, NOT OURS. A buoyant asset floats in a build through a-water's own
//`buoyant` component (../a-water/src/js/ocean-system/components/buoyant.js): Archimedes summed
//column by column over a box, a righting torque, and the energy governor that keeps it tame.
//a-land authors three numbers for it and nothing else — the BOX (the only collider buoyancy
//supports), where that box sits on the model, and the material's DENSITY. There is no solver
//choice to make: water has one buoyancy model (styles.md, "Cut").
//
//THE CONFIG, as it rides asset.config → objects.json → the build:
//   buoyant:  true                            the Import-options checkbox
//   buoyancy: { size:   [w, h, d],            box extents, METRES at import scale
//               offset: [x, y, z],            box centre minus the model's bounds centre, metres,
//                                             in the up-axis-corrected frame
//               density: kg/L,                of the MATERIAL — sea water is 1.025
//               scale:  s }                   the config.scale size/offset were authored at
//Metres "at import scale" means config.scale already applied; a placed instance's own scale
//multiplies on top, exactly as it does for the mesh.
//
//THE BOX FOLLOWS THE IMPORT SCALE. size/offset are metres, but metres measured on the model AT
//THE SCALE IT HAD when the box was drawn. Re-scale the asset afterwards (shrink a ship from 100 %
//to 40 %) and a box held in raw metres stays ship-at-100 % sized: the hull shrinks inside it, the
//waterline is worked out for the big box, and the small ship rides a metre above the sea.
//So the block remembers `scale`, and resolve() multiplies the box by config.scale / that — the
//box is glued to the model, exactly like the mesh. Every writer goes through resolve(), which
//stamps the current scale, so the stamp is always the scale the stored metres belong to. A block
//from before the stamp existed has no `scale` and is taken as authored at the current one.
//
//DENSITY IS ENTERED IN kg/L AND HANDED TO a-water AS A RATIO. `buoyant.density` is relative to
//water ("0.5 ⇒ half under"), and the sea is 1.025 kg/L, so the ratio is ρ / 1.025 — which is
//also the fraction of the box under water at rest, and what the tab's "Floats ~N %" line says.
//
//THE PREVIEW SOLVER (step below) IS A REDUCED COPY of buoyant's rigid path, for the Buoyancy
//tab's "Preview with wind" — a pane with no ocean in it. Same probes (four footprint corners at
//0.85 inset), same forces, same drag + governor, same tilt clamp; no FFT readback, ripples,
//drift or splashes, none of which a bobbing preview can show. If buoyant.js's rigid solver
//changes, change this to match, or the preview will promise a ride the world does not give.
//
//Pure ES5. No THREE, no DOM.

ALand.core = ALand.core || {};

(function(){

  var BU = {};

  BU.SEA_KG_L = 1.025;

  //The tab's chips. Steel is far past sinking — it is there to show what "Sinks" looks like, and
  //the slider tops out at 1.5 because nothing between 1.5 and 7.8 floats either.
  BU.PRESETS = [
    {name: 'Cork', density: 0.24}, {name: 'Hull', density: 0.30}, {name: 'Pine', density: 0.50},
    {name: 'Oak', density: 0.75}, {name: 'Ice', density: 0.92}, {name: 'Steel', density: 7.8}
  ];
  BU.DENSITY_MIN = 0.05;
  BU.DENSITY_MAX = 1.5;
  //Not a guess at the material (that was cut): a default has to be SOMETHING, and pine is the
  //row a raft, a crate and a dinghy all sit near.
  BU.DEFAULT_DENSITY = 0.5;
  BU.MIN_SIZE_M = 0.05;

  BU.relativeDensity = function(kgL){
    return Math.max(1e-3, (+kgL || BU.DEFAULT_DENSITY) / BU.SEA_KG_L);
  };
  //Fraction of the box's height under water at rest; >= 1 means it sinks.
  BU.submergedFraction = function(kgL){ return BU.relativeDensity(kgL); };

  //Model bounds → the up-axis-corrected frame. Z-up assets are turned -90° about X, which swaps
  //their Y and Z extents.
  BU.correctedSize = function(rawSize, upAxis){
    if(!rawSize) return [1, 1, 1];
    return upAxis === 'z' ? [rawSize.x, rawSize.z, rawSize.y] : [rawSize.x, rawSize.y, rawSize.z];
  };

  //The resolved buoyancy block for an asset config, defaults filled in. The default box is the
  //model's own bounds at import scale, centred on them — "Fit to object" as a button was cut,
  //but a box has to start somewhere and that is the one that is never wrong by much.
  BU.resolve = function(cfg, rawSize){
    cfg = cfg || {};
    var b = cfg.buoyancy || {};
    var sc = (cfg.scale != null ? +cfg.scale : 1) || 1;
    var cs = BU.correctedSize(rawSize, cfg.upAxis);
    var size = (b.size && b.size.length === 3) ? b.size.slice()
             : [cs[0] * sc, cs[1] * sc, cs[2] * sc];
    var off = (b.offset && b.offset.length === 3) ? b.offset.map(Number) : [0, 0, 0];
    //Authored at another import scale: carry the box along with the model.
    var at = +b.scale;
    if(b.size && at > 0 && isFinite(at) && at !== sc){
      var k = sc / at;
      for(var j = 0; j < 3; j++){ size[j] *= k; off[j] = (+off[j] || 0) * k; }
    }
    for(var i = 0; i < 3; i++) size[i] = Math.max(BU.MIN_SIZE_M, +size[i] || BU.MIN_SIZE_M);
    var dens = (b.density != null && isFinite(+b.density)) ? +b.density : BU.DEFAULT_DENSITY;
    return {size: size, offset: off, density: dens, scale: sc};
  };

  BU.isBuoyant = function(cfg){ return !!(cfg && cfg.buoyant); };

  //--- the preview's sea ------------------------------------------------------------------------
  //A handful of long-crested components standing in for a-water's spectrum at this wind speed:
  //the PEAK from a-water's own ω_p formula (WaveMask.peakK, its default 100 km fetch) and Hs from
  //fetch-limited JONSWAP capped at the fully developed Pierson–Moskowitz sea. The tail above the
  //peak falls as ω⁻⁵ like the real spectrum's, which is the chop that rocks a small hull; the
  //swell lifts it. Seeded, so the same wind always shows the same sea.
  var G = 9.80665;
  BU.windSea = function(U, fetchM){
    U = Math.max(0, +U || 0);
    var F = fetchM || 100000;
    if(U < 0.25) return {hs: 0, comps: []};
    var wp = Math.max(22.0 * Math.pow(G * G / (U * F), 1 / 3), 0.86 * G / U);
    var hs = Math.min(1.6e-3 * U * Math.sqrt(F / G), 0.0246 * U * U);
    var mult = [1.0, 1.3, 1.7, 2.2, 2.9, 3.8, 5.0];
    var amps = [], sum = 0, i;
    for(i = 0; i < mult.length; i++){
      var a = Math.pow(mult[i], -2.5);            //√S(ω) with S ∝ ω⁻⁵
      amps.push(a); sum += a * a;
    }
    //Hs = 4σ, σ² = Σ a²/2.
    var norm = (hs / 4) / Math.sqrt(sum / 2);
    var seed = 1234567;
    var rnd = function(){ seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    var comps = [];
    for(i = 0; i < mult.length; i++){
      var w = wp * mult[i], k = w * w / G;
      var dir = (rnd() - 0.5) * 1.4;              //±40° spread about the wind (+X)
      comps.push({a: amps[i] * norm, kx: k * Math.cos(dir), kz: k * Math.sin(dir), w: w,
                  ph: rnd() * Math.PI * 2});
    }
    return {hs: hs, tp: 2 * Math.PI / wp, comps: comps};
  };
  BU.seaHeight = function(sea, x, z, t){
    var c = sea.comps, y = 0;
    for(var i = 0; i < c.length; i++) y += c[i].a * Math.cos(c[i].kx * x + c[i].kz * z - c[i].w * t + c[i].ph);
    return y;
  };

  //--- the preview's body (a reduced buoyant.js rigid solver) -----------------------------------
  //State is the box CENTRE's height, its vertical speed, and a tilt (quaternion as [x,y,z,w],
  //world frame, about the centre) with angular speed about world X and Z. Defaults are buoyant's.
  var DEF = {gravity: 9.8, maxTilt: 25, linearDrag: 0.8, formDrag: 0.25, angularDrag: 1.2,
             angularFormDrag: 0.4, energyDamping: 0.6};

  BU.createBody = function(size, kgL, y0){
    var sx = size[0], sy = size[1], sz = size[2];
    var rho = BU.relativeDensity(kgL), RHO_W = 1000, g = DEF.gravity;
    var mass = Math.max(1e-3, rho * RHO_W * sx * sy * sz);
    var hx = sx * 0.5 * 0.85, hz = sz * 0.5 * 0.85;
    return {
      size: [sx, sy, sz], halfH: sy * 0.5, mass: mass,
      colArea: sx * sz / 4, rhoG: RHO_W * g,
      Ix: mass / 12 * (sy * sy + sz * sz), Iz: mass / 12 * (sx * sx + sy * sy),
      eRef: Math.max(1e-3, mass * g * sy * 0.5),
      probes: [[hx, hz], [-hx, hz], [hx, -hz], [-hx, -hz]],
      y: y0 || 0, vy: 0, q: [0, 0, 0, 1], wx: 0, wz: 0
    };
  };

  //Rotate local vector v by quaternion q (x, y, z, w).
  function _rot(q, vx, vy, vz, out){
    var qx = q[0], qy = q[1], qz = q[2], qw = q[3];
    var ix = qw * vx + qy * vz - qz * vy, iy = qw * vy + qz * vx - qx * vz,
        iz = qw * vz + qx * vy - qy * vx, iw = -qx * vx - qy * vy - qz * vz;
    out[0] = ix * qw + iw * -qx + iy * -qz - iz * -qy;
    out[1] = iy * qw + iw * -qy + iz * -qx - ix * -qz;
    out[2] = iz * qw + iw * -qz + ix * -qy - iy * -qx;
    return out;
  }
  BU.rotate = _rot;

  var _v = [0, 0, 0];
  //Advance one step against height(x, z) → water y. dt in seconds (clamped like buoyant's).
  BU.step = function(b, height, dt){
    dt = Math.min(0.05, Math.max(0, dt));
    if(dt <= 0) return b;
    var Fup = 0, Tx = 0, Tz = 0, subSum = 0, n = b.probes.length;
    for(var i = 0; i < n; i++){
      _rot(b.q, b.probes[i][0], 0, b.probes[i][1], _v);
      var wx = _v[0], wy = _v[1] + b.y, wz = _v[2];
      var water = height(wx, wz);
      var subH = Math.min(2 * b.halfH, Math.max(0, water - (wy - b.halfH)));
      subSum += subH;
      if(subH <= 0) continue;
      var Fy = b.rhoG * b.colArea * subH;
      Fup += Fy;
      Tx += -wz * Fy;
      Tz +=  wx * Fy;
    }
    b.vy += ((Fup - b.mass * DEF.gravity) / b.mass) * dt;
    b.wx += (Tx / b.Ix) * dt;
    b.wz += (Tz / b.Iz) * dt;

    var gate = subSum / (n * 2 * b.halfH);
    b.submerged = gate;
    var Ek = 0.5 * b.mass * b.vy * b.vy + 0.5 * (b.Ix * b.wx * b.wx + b.Iz * b.wz * b.wz);
    var gov = 1 + DEF.energyDamping * (Ek / b.eRef);
    var linC = (DEF.linearDrag + DEF.formDrag * Math.abs(b.vy)) * gov * gate;
    var angS = Math.sqrt(b.wx * b.wx + b.wz * b.wz);
    var angC = (DEF.angularDrag + DEF.angularFormDrag * angS) * gov * gate;
    b.vy /= (1 + linC * dt);
    var att = 1 / (1 + angC * dt);
    b.wx *= att; b.wz *= att;
    b.vy = Math.max(-40, Math.min(40, b.vy));
    b.y += b.vy * dt;

    var wl = Math.sqrt(b.wx * b.wx + b.wz * b.wz);
    if(wl > 1e-6){
      var h = wl * dt * 0.5, s = Math.sin(h) / wl;
      var dx = b.wx * s, dz = b.wz * s, dw = Math.cos(h);
      var q = b.q, qx = q[0], qy = q[1], qz = q[2], qw = q[3];
      //dq · q (premultiply, world frame)
      q[0] = dw * qx + dx * qw + 0 * qz - dz * qy;
      q[1] = dw * qy - dx * qz + 0 * qw + dz * qx;
      q[2] = dw * qz + dx * qy - 0 * qx + dz * qw;
      q[3] = dw * qw - dx * qx - 0 * qy - dz * qz;
      var ql = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]) || 1;
      q[0] /= ql; q[1] /= ql; q[2] /= ql; q[3] /= ql;
    }
    var maxA = DEF.maxTilt * Math.PI / 180;
    var tilt = 2 * Math.acos(Math.min(1, Math.abs(b.q[3])));
    if(tilt > maxA && tilt > 1e-5){
      //slerp toward identity by (1 − maxA/tilt): scale the rotation angle down to maxA.
      var sgn = b.q[3] < 0 ? -1 : 1;
      var axl = Math.sqrt(b.q[0] * b.q[0] + b.q[1] * b.q[1] + b.q[2] * b.q[2]) || 1;
      var sh = Math.sin(maxA * 0.5) / axl;
      b.q = [b.q[0] * sh * sgn, b.q[1] * sh * sgn, b.q[2] * sh * sgn, Math.cos(maxA * 0.5)];
      b.wx *= 0.3; b.wz *= 0.3;
    }
    return b;
  };

  //What a placed buoyant instance hands a-water: the attribute string for `buoyant`, with the
  //box in WORLD metres for that instance (`instScale` = [sx, sy, sz] of the instance).
  BU.buoyantAttr = function(res, instScale){
    var s = instScale || [1, 1, 1];
    var w = res.size[0] * s[0], h = res.size[1] * s[1], d = res.size[2] * s[2];
    return 'size: ' + w.toFixed(4) + ' ' + h.toFixed(4) + ' ' + d.toFixed(4) +
           '; density: ' + BU.relativeDensity(res.density).toFixed(4);
  };

  ALand.core.buoyancy = BU;
})();
