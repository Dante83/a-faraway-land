//runtime/terrain/WindEnv — the BAKED wind environment: what is blowing where, decided at ⌘B.
//
//WHY BAKE IT. At runtime the wind's source scan had to work out three things around the
//listener, and each was fragile in a shipped build:
//  surface   decoded from the splat tiles on the CPU — asynchronous (the premultiply fix), and
//            silent for any tile not yet streamed;
//  canopy    every placed instance walked on every 2 m of movement (≈2 ms on 30k), and only
//            the instances the instancer had finished building;
//  walls     24 height reads per scan to find a gorge.
//The editor already HAS all of it, reliably, at bake time. So it is reduced to a coarse grid
//and shipped: a build reads three small arrays and never touches the splat or the instancer
//to know what the wind is blowing over.
//
//WHAT ONE CELL HOLDS (CELL_BYTES = 20, cellM metres square, x-fastest):
//   0..3   surface   top two surface types + their shares     (type 255 = unknown → live read)
//   4..9   canopy    top two swaying classes: type, ENERGY Σh² (log-coded), mean height
//  10..17  walls     wallness per azimuth sector, 0..255 → 0..1 (see wallsAt)
//  18..19  rims      which WALL_RADII_M ring each sector's rim sits on, 2 bits × 8
//⚠ CANOPY STORES ENERGY, NOT A COUNT. The voice ladder sums POWER — each tree contributes
//(height / distance)² — so a cell standing for n trees must contribute Σh²/d² to sound exactly
//as loud as the n trees would. Its "equivalent height" is √Σh².
//
//THE FILE (wind-env.bin): 'AWE1' · u32 header length · header JSON · pad to 4 · cells.
//Self-describing, so map.json only needs to say it exists: `sound.windEnv = { url, version }`.
//
//Pure: no THREE, no DOM, no director. The bake takes sampler functions, the queries take an
//env. Node-testable both ways (tests/test-wind-sound/wind-env.test.js).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var WE = {};
  WE.VERSION = 1;
  WE.CELL_BYTES = 20;
  WE.SECTORS = 8;
  WE.UNKNOWN = 255;

  //Gorge geometry, shared by the bake and the live fallback (WindSourceScan.scanTerrain) so the
  //two can never disagree about what a wall is. See wallsAt.
  WE.WALL_RADII_M = [15, 40, 90];
  WE.WALL_MIN_DEG = 10;
  WE.WALL_FULL_DEG = 30;
  WE.EAR_HEIGHT_M = 1.7;

  WE.smoothstep = function(a, b, x){
    if(!(x === x)) return 0;
    var t = (x - a) / (b - a);
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return t * t * (3 - 2 * t);
  };

  //Per azimuth sector, how much of a WALL stands around (x, z): the horizon angle seen from
  //the ear, smoothstepped WALL_MIN_DEG → WALL_FULL_DEG, and which ring its highest point is
  //on. Sector 0 is north (−z), clockwise. `heightAt(x, z)` returns metres or NaN for unknown;
  //an unknown sample is skipped, never read as sea level (a missing tile would look like a
  //cliff edge). Returns null when the ground under the listener itself is unknown.
  WE.wallsAt = function(heightAt, x, z, sectors, out){
    var S = sectors || WE.SECTORS;
    var h0 = heightAt(x, z);
    if(!isFinite(h0)) return null;
    out = out || { wall: [], rim: [] };
    out.wall.length = 0; out.rim.length = 0;
    var eye = h0 + WE.EAR_HEIGHT_M, R = WE.WALL_RADII_M;
    for(var s = 0; s < S; s++){
      var a = (s / S) * Math.PI * 2, sx = Math.sin(a), sz = -Math.cos(a);
      var best = -90, bestR = 0;
      for(var r = 0; r < R.length; r++){
        var h = heightAt(x + sx * R[r], z + sz * R[r]);
        if(!isFinite(h)) continue;
        var deg = Math.atan2(h - eye, R[r]) * 180 / Math.PI;
        if(deg > best){ best = deg; bestR = r; }
      }
      out.wall.push(WE.smoothstep(WE.WALL_MIN_DEG, WE.WALL_FULL_DEG, best));
      out.rim.push(bestR);
    }
    return out;
  };

  //A cell size for a world: ~256 cells across the long side, a power of two, 8..32 m.
  WE.cellFor = function(worldX, worldZ){
    var c = Math.max(worldX, worldZ) / 256, p = 8;
    while(p < c && p < 32) p *= 2;
    return p;
  };

  function encE(e){ var v = Math.round(16 * Math.log(1 + Math.max(0, e)) / Math.LN2); return v > 255 ? 255 : v; }
  function decE(v){ return Math.pow(2, v / 16) - 1; }
  WE._encE = encE; WE._decE = decE;

  //--- the bake ------------------------------------------------------------------------------
  //opts: { worldX, worldZ, cellM?,
  //        surfaceAt(x, z) -> { surfaceType: weight } | null   (null = not known),
  //        candidates: [{ cls, x, z, heightM }]                 (every swaying instance),
  //        heightAt(x, z) -> metres | NaN,
  //        onProgress(frac)? }
  //Returns { header, cells: Uint8Array }.
  WE.bake = function(opts){
    var W = opts.worldX, D = opts.worldZ;
    var cellM = opts.cellM || WE.cellFor(W, D);
    var nx = Math.max(1, Math.ceil(W / cellM)), nz = Math.max(1, Math.ceil(D / cellM));
    var BPC = WE.CELL_BYTES, cells = new Uint8Array(nx * nz * BPC);
    var classes = [], clsIdx = {};
    function intern(t){
      var i = clsIdx[t];
      if(i === undefined){ i = clsIdx[t] = classes.length; classes.push(t); }
      return i > 254 ? WE.UNKNOWN : i;
    }

    //canopy: energy and height sums per (cell, class), one pass over the instances
    var canopy = {};                                   //cellIndex -> { cls: [Σh², Σh, n] }
    var C = opts.candidates || [];
    for(var k = 0; k < C.length; k++){
      var c = C[k];
      if(!(c.heightM > 0) || !c.cls) continue;
      var ix = Math.floor(c.x / cellM), iz = Math.floor(c.z / cellM);
      if(ix < 0 || iz < 0 || ix >= nx || iz >= nz) continue;
      var ci = ix + iz * nx, slot = canopy[ci] || (canopy[ci] = {});
      var acc = slot[c.cls] || (slot[c.cls] = [0, 0, 0]);
      acc[0] += c.heightM * c.heightM; acc[1] += c.heightM; acc[2]++;
    }

    var walls = { wall: [], rim: [] };
    for(var z = 0; z < nz; z++){
      for(var x = 0; x < nx; x++){
        var idx = x + z * nx, o = idx * BPC;
        var cx = (x + 0.5) * cellM, cz = (z + 0.5) * cellM;

        //surface: top two types
        var m = opts.surfaceAt ? opts.surfaceAt(cx, cz) : null;
        cells[o] = cells[o + 2] = WE.UNKNOWN;
        if(m){
          var tot = 0, a = null, aw = 0, b = null, bw = 0, t;
          for(t in m){ if(m.hasOwnProperty(t) && m[t] > 0) tot += m[t]; }
          for(t in m){
            if(!m.hasOwnProperty(t) || !(m[t] > 0)) continue;
            if(m[t] > aw){ b = a; bw = aw; a = t; aw = m[t]; } else if(m[t] > bw){ b = t; bw = m[t]; }
          }
          if(a && tot > 0){ cells[o] = intern(a); cells[o + 1] = Math.round(255 * aw / tot); }
          if(b && tot > 0){ cells[o + 2] = intern(b); cells[o + 3] = Math.round(255 * bw / tot); }
        }

        //canopy: top two classes by energy
        cells[o + 4] = cells[o + 7] = WE.UNKNOWN;
        var sl = canopy[idx];
        if(sl){
          var ka = null, ea = 0, kb = null, eb = 0;
          for(var cl in sl){
            if(!sl.hasOwnProperty(cl)) continue;
            var e = sl[cl][0];
            if(e > ea){ kb = ka; eb = ea; ka = cl; ea = e; } else if(e > eb){ kb = cl; eb = e; }
          }
          if(ka){
            cells[o + 4] = intern(ka); cells[o + 5] = encE(ea);
            cells[o + 6] = Math.min(255, Math.round(4 * sl[ka][1] / sl[ka][2]));     //¼ m units
          }
          if(kb){
            cells[o + 7] = intern(kb); cells[o + 8] = encE(eb);
            cells[o + 9] = Math.min(255, Math.round(4 * sl[kb][1] / sl[kb][2]));
          }
        }

        //walls + rims
        var wr = opts.heightAt ? WE.wallsAt(opts.heightAt, cx, cz, WE.SECTORS, walls) : null;
        if(wr){
          var rims = 0;
          for(var s = 0; s < WE.SECTORS; s++){
            cells[o + 10 + s] = Math.round(255 * wr.wall[s]);
            rims |= (wr.rim[s] & 3) << (2 * s);
          }
          cells[o + 18] = rims & 255; cells[o + 19] = (rims >> 8) & 255;
        }
      }
      if(opts.onProgress && (z & 15) === 0) opts.onProgress(z / nz);
    }
    return {
      header: { version: WE.VERSION, cellM: cellM, nx: nx, nz: nz, worldX: W, worldZ: D,
                sectors: WE.SECTORS, wallRadiiM: WE.WALL_RADII_M.slice(), classes: classes,
                cellBytes: BPC },
      cells: cells
    };
  };

  //--- the file --------------------------------------------------------------------------------
  WE.encode = function(baked){
    var json = JSON.stringify(baked.header);
    var hb = (typeof TextEncoder !== 'undefined') ? new TextEncoder().encode(json)
                                                   : Buffer.from(json, 'utf8');
    var pad = (4 - ((8 + hb.length) % 4)) % 4;
    var total = 8 + hb.length + pad + baked.cells.length;
    var out = new Uint8Array(total), dv = new DataView(out.buffer);
    out[0] = 65; out[1] = 87; out[2] = 69; out[3] = 49;          //'AWE1'
    dv.setUint32(4, hb.length, true);
    out.set(hb, 8);
    out.set(baked.cells, 8 + hb.length + pad);
    return out.buffer;
  };

  //ArrayBuffer -> env, or null for anything that is not a wind-env of a version we read.
  WE.parse = function(buf){
    if(!buf || buf.byteLength < 8) return null;
    var u8 = new Uint8Array(buf), dv = new DataView(buf);
    if(u8[0] !== 65 || u8[1] !== 87 || u8[2] !== 69 || u8[3] !== 49) return null;
    var n = dv.getUint32(4, true);
    if(8 + n > buf.byteLength) return null;
    var txt = (typeof TextDecoder !== 'undefined') ? new TextDecoder().decode(u8.subarray(8, 8 + n))
                                                    : Buffer.from(u8.subarray(8, 8 + n)).toString('utf8');
    var h;
    try { h = JSON.parse(txt); } catch(e){ return null; }
    if(!h || h.version !== WE.VERSION || h.cellBytes !== WE.CELL_BYTES) return null;
    var pad = (4 - ((8 + n) % 4)) % 4, start = 8 + n + pad;
    if(start + h.nx * h.nz * WE.CELL_BYTES > buf.byteLength) return null;
    return { header: h, cells: new Uint8Array(buf, start, h.nx * h.nz * WE.CELL_BYTES) };
  };

  //--- runtime queries -------------------------------------------------------------------------
  function cellOf(env, x, z){
    var h = env.header, ix = Math.floor(x / h.cellM), iz = Math.floor(z / h.cellM);
    if(ix < 0 || iz < 0 || ix >= h.nx || iz >= h.nz) return -1;
    return ix + iz * h.nx;
  }

  //{ surfaceType: share } at (x, z), or null when the bake did not know (→ read live).
  WE.surfaceAt = function(env, x, z, out){
    var ci = cellOf(env, x, z);
    if(ci < 0) return null;
    var o = ci * WE.CELL_BYTES, c = env.cells, K = env.header.classes;
    if(c[o] === WE.UNKNOWN) return null;
    out = out || {};
    for(var k in out) if(out.hasOwnProperty(k)) delete out[k];
    out[K[c[o]]] = c[o + 1] / 255;
    if(c[o + 2] !== WE.UNKNOWN) out[K[c[o + 2]]] = (out[K[c[o + 2]]] || 0) + c[o + 3] / 255;
    return out;
  };

  //Every canopy cell within radiusM of (x, z), as candidates for core/wind-voices: flagged
  //`cell` (never promoted to a near voice), `hEq` = √Σh² carries the energy, `heightM` the
  //mean height (for the plant's response rate). Appends to `out`.
  WE.canopyCells = function(env, x, z, radiusM, out){
    var h = env.header, cm = h.cellM, c = env.cells, K = h.classes, B = WE.CELL_BYTES;
    var r = Math.ceil(radiusM / cm), cx = Math.floor(x / cm), cz = Math.floor(z / cm);
    var R2 = radiusM * radiusM;
    for(var iz = cz - r; iz <= cz + r; iz++){
      if(iz < 0 || iz >= h.nz) continue;
      for(var ix = cx - r; ix <= cx + r; ix++){
        if(ix < 0 || ix >= h.nx) continue;
        var px = (ix + 0.5) * cm, pz = (iz + 0.5) * cm, dx = px - x, dz = pz - z;
        if(dx * dx + dz * dz > R2) continue;
        var o = (ix + iz * h.nx) * B;
        for(var j = 0; j < 2; j++){
          var t = c[o + 4 + 3 * j];
          if(t === WE.UNKNOWN) continue;
          var e = decE(c[o + 5 + 3 * j]);
          if(!(e > 0)) continue;
          out.push({ cell: true, cls: K[t], x: px, z: pz, y: 0,
                     hEq: Math.sqrt(e), heightM: c[o + 6 + 3 * j] / 4 || 1 });
        }
      }
    }
    return out;
  };

  //{ wall: [S], rim: [S] (ring index) } at (x, z) from the bake, or null outside / not baked.
  WE.wallsFromEnv = function(env, x, z, out){
    var ci = cellOf(env, x, z);
    if(ci < 0) return null;
    var o = ci * WE.CELL_BYTES, c = env.cells, S = env.header.sectors || WE.SECTORS;
    out = out || { wall: [], rim: [] };
    out.wall.length = 0; out.rim.length = 0;
    var rims = c[o + 18] | (c[o + 19] << 8);
    for(var s = 0; s < S; s++){ out.wall.push(c[o + 10 + s] / 255); out.rim.push((rims >> (2 * s)) & 3); }
    return out;
  };

  ALand.runtime.terrain.WindEnv = WE;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = ALand.runtime.terrain.WindEnv; }
