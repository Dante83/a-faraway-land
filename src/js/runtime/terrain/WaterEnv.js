//runtime/terrain/WaterEnv — the BAKED water sound environment: what moving water is where,
//decided at ⌘B from the water solve.
//
//WHY BAKE IT. The runtime has the water tiles, but they answer "what is the water level here",
//one texel at a time, only where streamed. A sound needs the opposite question — "where, within
//a few hundred metres, is water making noise, and how much" — and the editor already holds the
//whole solve in memory at bake time (discharge, velocity, depth, the Froude-derived energy).
//So it is reduced to a sparse list of NOISY cells and shipped, and a build never decodes a
//water tile to know a river is there.
//
//WHAT IS KEPT. Only MOVING water (speed or energy above a floor): rivers, creeks, rapids. Still
//water — lakes, the sea — is silent here on purpose; shores and lapping are a later phase and
//will be driven by wind × fetch, not by the solve's velocity (which is exactly 0 in a pond).
//
//ONE CELL (cellM metres square), FIELDS floats, all world units:
//   x, z   the POWER-weighted centroid of the noisy water in the cell (the sound sits where the
//          noise is, not at the cell centre: a creek crossing a cell's corner sounds from it)
//   y      area-weighted water surface height, m
//   A      wet moving area, m²
//   v      area-weighted surface speed, m/s
//   e      area-weighted energy, 0..1
//   Q      the largest discharge through the cell, m³/s (the channel's size)
//   d      area-weighted depth, m
//
//FALLS ride in the header: { x, y, z (the plunge), topY, Q, H (drop), width }.
//
//THE FILE (water-env.bin): 'AWW1' · u32 header length · header JSON · pad to 4 · Float32 cells.
//Self-describing; map.json only says it exists: `sound.waterEnv = { url, version, cellM }`.
//
//Pure: no THREE, no DOM, no director. Node-testable (tests/test-water-sound).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var WE = {};
  WE.VERSION = 1;
  WE.MAGIC = 'AWW1';
  WE.FIELDS = ['x', 'z', 'y', 'A', 'v', 'e', 'Q', 'd'];
  WE.F = WE.FIELDS.length;
  WE.BUCKET_M = 64;
  //What counts as moving water. Below these a cell is still (and silent): the solve writes
  //exactly 0 velocity in ponds and the sea, and a few cm/s of drift is not audible.
  WE.MIN_SPEED = 0.1;
  WE.MIN_ENERGY = 0.05;
  WE.MIN_DEPTH = 0.01;

  //Cell size: fine enough that a creek's cells follow its line (sound positions are centroids,
  //so this is the spacing of the dots, not a blur), coarse enough to stay small on big worlds.
  WE.cellFor = function(worldX, worldZ){
    var m = Math.max(+worldX || 0, +worldZ || 0);
    return Math.max(8, Math.ceil(m / 1024));
  };

  //opts: { level (normalised; -1 dry), depth (m), velX, velZ (m/s), energy (0..1),
  //        discharge (m³/s), w, h, worldX, worldZ, vr0, vScale, cellM?, falls? (world units),
  //        onProgress? }
  WE.bake = function(opts){
    var w = opts.w | 0, h = opts.h | 0, X = +opts.worldX, Z = +opts.worldZ;
    var cellM = opts.cellM > 0 ? +opts.cellM : WE.cellFor(X, Z);
    var nx = Math.ceil(X / cellM), nz = Math.ceil(Z / cellM);
    var kx = X / w, kz = Z / h, a = kx * kz;
    var vr0 = +opts.vr0 || 0, vS = +opts.vScale || 1;
    var depth = opts.depth, level = opts.level, vx = opts.velX, vz = opts.velZ;
    var en = opts.energy, Qa = opts.discharge;
    //Sparse accumulation: most of a world is dry or still.
    var acc = new Map();
    for(var j = 0; j < h; j++){
      for(var i = 0; i < w; i++){
        var k = j * w + i;
        var d = depth ? depth[k] : 0;
        if(!(d > WE.MIN_DEPTH)) continue;
        if(level && !(level[k] >= 0)) continue;
        var sx = vx ? vx[k] : 0, sz = vz ? vz[k] : 0;
        var sp = Math.sqrt(sx * sx + sz * sz), e = en ? en[k] : 0;
        if(!(sp > WE.MIN_SPEED) && !(e > WE.MIN_ENERGY)) continue;
        var px = (i + 0.5) * kx, pz = (j + 0.5) * kz;
        var ci = Math.min(nx - 1, (px / cellM) | 0), cj = Math.min(nz - 1, (pz / cellM) | 0);
        var key = cj * nx + ci;
        var c = acc.get(key);
        if(!c){ c = { A: 0, W: 0, wx: 0, wz: 0, ax: 0, az: 0, y: 0, v: 0, e: 0, Q: 0, d: 0 }; acc.set(key, c); }
        //The noise power proxy: area × speed² × (a floor + the turbulence). Centroid weight only;
        //loudness itself is the recipe's to decide from the drivers.
        var pw = a * sp * sp * (0.2 + e);
        c.A += a; c.W += pw;
        c.wx += pw * px; c.wz += pw * pz; c.ax += a * px; c.az += a * pz;
        c.y += a * (level ? vr0 + level[k] * vS : 0);
        c.v += a * sp; c.e += a * e; c.d += a * d;
        var q = Qa ? Qa[k] : 0;
        if(q > c.Q) c.Q = q;
      }
      if(opts.onProgress && (j & 63) === 0) opts.onProgress(j / h);
    }
    var keys = Array.from(acc.keys()).sort(function(p, q){ return p - q; });
    var F = WE.F, cells = new Float32Array(keys.length * F);
    for(var n = 0; n < keys.length; n++){
      var cc = acc.get(keys[n]), o = n * F, A = cc.A;
      var useW = cc.W > 1e-9;
      cells[o]     = useW ? cc.wx / cc.W : cc.ax / A;
      cells[o + 1] = useW ? cc.wz / cc.W : cc.az / A;
      cells[o + 2] = cc.y / A;
      cells[o + 3] = A;
      cells[o + 4] = cc.v / A;
      cells[o + 5] = cc.e / A;
      cells[o + 6] = cc.Q;
      cells[o + 7] = cc.d / A;
    }
    return {
      header: { version: WE.VERSION, cellM: cellM, nx: nx, nz: nz, worldX: X, worldZ: Z,
                fields: WE.FIELDS, count: keys.length, falls: WE.cleanFalls(opts.falls) },
      cells: cells
    };
  };

  //Falls, sanitised to { x, y, z, topY, Q, H, width }: nothing non-finite reaches a header.
  WE.cleanFalls = function(falls){
    var out = [];
    for(var i = 0; falls && i < falls.length; i++){
      var f = falls[i], r = function(v){ return Math.round(v * 100) / 100; };
      if(!f || !isFinite(f.x) || !isFinite(f.z) || !(f.Q > 0) || !(f.H > 0)) continue;
      out.push({ x: r(f.x), y: r(isFinite(f.y) ? f.y : 0), z: r(f.z),
                 topY: r(isFinite(f.topY) ? f.topY : (f.y || 0) + f.H),
                 Q: r(f.Q), H: r(f.H), width: r(f.width > 0 ? f.width : 2) });
    }
    return out;
  };

  //map.json's `simulation.waterfalls` (world units, written by the water export) → falls. The
  //runtime's fallback when no water-env.bin exists yet: a world baked before water sound still
  //hears its falls. The plunge is the pool centre when the fall has a carved site, else the
  //bottom of the drop.
  WE.fallsFromSimulation = function(sim){
    var src = (sim && sim.waterfalls) || [], out = [];
    for(var i = 0; i < src.length; i++){
      var f = src[i];
      if(!f || !f.top || !f.bottom) continue;
      var pool = f.site && f.site.pool && f.site.pool.centre;
      var p = pool || f.bottom;
      out.push({ x: +p[0], y: +p[1], z: +p[2], topY: +f.top[1],
                 Q: +f.discharge, H: +f.drop, width: +f.width });
    }
    return WE.cleanFalls(out);
  };

  WE.encode = function(res){
    var json = JSON.stringify(res.header);
    var hb = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(json) : Buffer.from(json, 'utf8');
    var pre = 8 + hb.length, pad = (4 - (pre % 4)) % 4;
    var total = pre + pad + res.cells.byteLength;
    var buf = new ArrayBuffer(total), u8 = new Uint8Array(buf), dv = new DataView(buf);
    for(var i = 0; i < 4; i++) u8[i] = WE.MAGIC.charCodeAt(i);
    dv.setUint32(4, hb.length, true);
    u8.set(hb, 8);
    new Uint8Array(buf, pre + pad, res.cells.byteLength).set(new Uint8Array(res.cells.buffer, res.cells.byteOffset, res.cells.byteLength));
    return buf;
  };

  //→ env { header, cells, falls, n, buckets } or null for anything this runtime cannot read.
  WE.parse = function(buf){
    try {
      if(!buf || buf.byteLength < 8) return null;
      var u8 = new Uint8Array(buf);
      for(var i = 0; i < 4; i++) if(u8[i] !== WE.MAGIC.charCodeAt(i)) return null;
      var hl = new DataView(buf).getUint32(4, true);
      if(8 + hl > buf.byteLength) return null;
      var bytes = u8.subarray(8, 8 + hl);
      var json = typeof TextDecoder !== 'undefined' ? new TextDecoder().decode(bytes) : Buffer.from(bytes).toString('utf8');
      var header = JSON.parse(json);
      if(!header || header.version !== WE.VERSION) return null;
      var pre = 8 + hl, pad = (4 - (pre % 4)) % 4;
      var n = header.count | 0, F = (header.fields && header.fields.length) || WE.F;
      if(F !== WE.F || pre + pad + n * F * 4 > buf.byteLength) return null;
      var cells = new Float32Array(buf.slice(pre + pad, pre + pad + n * F * 4));
      return WE.index({ header: header, cells: cells, falls: header.falls || [], n: n });
    } catch(e){ return null; }
  };

  //A coarse bucket grid for "cells near (x, z)". Also used on a freshly baked result.
  WE.index = function(env){
    var B = WE.BUCKET_M, F = WE.F, buckets = new Map();
    for(var i = 0; i < env.n; i++){
      var bx = Math.floor(env.cells[i * F] / B), bz = Math.floor(env.cells[i * F + 1] / B);
      var k = bx + ',' + bz, list = buckets.get(k);
      if(!list){ list = []; buckets.set(k, list); }
      list.push(i);
    }
    env.buckets = buckets;
    return env;
  };

  //Indices of every cell within r of (x, z), into `out` (reused).
  WE.cellsNear = function(env, x, z, r, out){
    out = out || [];
    out.length = 0;
    if(!env || !env.buckets) return out;
    var B = WE.BUCKET_M, F = WE.F, r2 = r * r, c = env.cells;
    var b0x = Math.floor((x - r) / B), b1x = Math.floor((x + r) / B);
    var b0z = Math.floor((z - r) / B), b1z = Math.floor((z + r) / B);
    for(var bz = b0z; bz <= b1z; bz++){
      for(var bx = b0x; bx <= b1x; bx++){
        var list = env.buckets.get(bx + ',' + bz);
        if(!list) continue;
        for(var j = 0; j < list.length; j++){
          var i = list[j], dx = c[i * F] - x, dz = c[i * F + 1] - z;
          if(dx * dx + dz * dz <= r2) out.push(i);
        }
      }
    }
    return out;
  };

  ALand.runtime.terrain.WaterEnv = WE;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = ALand.runtime.terrain.WaterEnv; }
