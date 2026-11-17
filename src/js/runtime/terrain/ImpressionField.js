//terrain/ImpressionField — REAL footprints: a runtime displacement overlay the avatar's
//contact events stamp into the ground. Not decals — the terrain vertex shader SUBTRACTS
//this field from the displaced surface (terrain.vert, behind u_impressionOn) and the
//fragment side shades the dent, so a walk across mud leaves actual pressed prints that
//deepen under a heavier body and relax at the material's own rebound rate (snow holds
//for an hour, grass springs back in seconds).
//
//SESSION-SCOPED WINDOW. One n×n R32F grid at cellM metres/texel (default 512² × 4 cm ≈
//a 20.5 m square) that FOLLOWS the tracked avatar: when the body nears the border the
//window scrolls by whole texels (overlap copied, the exposed band zeroed — prints left
//behind are gone, documented and accepted for v1). Nothing here touches the authored
//terrain data, the undo journal, or the LOD pyramid.
//
//Stamp law (movement.js is the authority):
//  depth0 = sinkFor(movement, profile) · squish        (the PLASTIC part of the sink)
//  step   → a footLenM×footWidthM ellipse rotated to the stride, full depth
//  land   → both feet, depth × min(3, impact/3)        (a hard landing craters)
//  sit    → a wide shallow seat ellipse (0.45×0.35 m, depth × 0.5)
//  slide  → a drag streak (long shallow ellipse along the velocity)
//  max-combine: a later, deeper press deepens an existing print — "squish both ways"
//  (two-way rebound interaction is future work)
//Relaxation: depth *= exp(−dt/reboundTimeS) per texel (rebound captured AT STAMP TIME
//from the material, capped at maxHoldS so a trail fades out behind a runner even in snow),
//zeroed under 2 mm. Rigid ground (rebound 0) never dents.
//
//THE AVATAR'S OWN SOLE (2026-11-17). A contact may carry `print`, the avatar's baked sole
//(a-loveable-avatar runtime/avatar/FootprintBake.js) and where it stood:
//  print: { x, z, yawRad,               the anchor (under the ankle) and the foot's heading
//           wet: 0..1,                  how wet that sole is (the avatar's Wetness.sole)
//           sole: { cols, rows, cellM,  a small grid in the FOOT's frame: columns across (+right),
//                   originRightM,       rows along (+forward, heel first); the grid's corner
//                   originFwdM,         relative to the anchor, in metres
//                   press: [0..1],      where the sole bears on firm ground (heel, ball, toes, tread)
//                   cover: [0..1] } }   the whole outline the foot sinks through in deep ground
//A shallow press shows `press` (a heel and a ball, the arch missing); a deep one sinks the
//whole outline (`cover`), blended by depth. Without a sole it is the ellipse above.
//  kind 'footprint' — the avatar's planted foot, exactly where its foot IK put it (no sound:
//                     foley rides the 'step'); a 'step' with print: false defers to those.
//WET SOLES leave WATER, not a dent, so they print even on rock: the G channel holds a
//wetness the terrain shades with the same look as the wet bank (darker where porous, a
//gloss where sealed), drying in wetDryS (longer on porous ground, which drinks it in).
//
//The array math is pure (Node tests drive it); THREE texture upkeep is a thin layer.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  function ImpressionField(opts){
    opts = opts || {};
    this.n = opts.n | 0 || 512;
    this.cellM = +opts.cellM || 0.04;
    this.extentM = this.n * this.cellM;
    this.originX = 0; this.originZ = 0;
    this.depth = new Float32Array(this.n * this.n);      //metres pressed in
    this.rebound = new Float32Array(this.n * this.n);    //per-texel reboundTimeS
    this.wet = new Float32Array(this.n * this.n);        //0..1 water a wet sole left
    this.dryS = new Float32Array(this.n * this.n);       //per-texel drying time constant
    //The longest a print holds, s (0, the default here = the material's own rebound,
    //uncapped). Snow keeps a print for an hour by its table; land-terrain caps a live trail
    //(its `footprint-hold`) so it fades out behind a runner.
    this.maxHoldS = Math.max(0, +opts.maxHoldS || 0);
    this.wetDryS = +opts.wetDryS > 0 ? +opts.wetDryS : 25;   //sealed ground (stone); porous ×1.6
    this.texture = null;                                  //THREE.DataTexture (browser)
    this._rg = null;                                      //interleaved upload buffer
    this._dirty = false;
    this._relaxAcc = 0;
  }

  //Centre the window on a point (first placement / respawn teleports).
  ImpressionField.prototype.center = function(x, z){
    this.originX = x - this.extentM / 2;
    this.originZ = z - this.extentM / 2;
    this.depth.fill(0);
    this.rebound.fill(0);
    this.wet.fill(0);
    this.dryS.fill(0);
    this._dirty = true;
  };

  //Follow the avatar: when it leaves the middle half, scroll by whole texels — the
  //overlapping prints ride along, the newly exposed band starts clean.
  ImpressionField.prototype.follow = function(x, z){
    var quarter = this.extentM / 4;
    var cx = this.originX + this.extentM / 2, cz = this.originZ + this.extentM / 2;
    if(Math.abs(x - cx) < quarter && Math.abs(z - cz) < quarter) return false;
    var dx = Math.round((x - cx) / this.cellM), dz = Math.round((z - cz) / this.cellM);
    this._scroll(dx, dz);
    return true;
  };

  ImpressionField.prototype._scroll = function(dx, dz){
    var n = this.n;
    var nd = new Float32Array(n * n), nr = new Float32Array(n * n);
    var nw = new Float32Array(n * n), ns = new Float32Array(n * n);
    for(var z = 0; z < n; z++){
      var sz = z + dz;
      if(sz < 0 || sz >= n) continue;
      for(var x = 0; x < n; x++){
        var sx = x + dx;
        if(sx < 0 || sx >= n) continue;
        var si = sz * n + sx;
        if(this.depth[si] > 0){
          nd[z * n + x] = this.depth[si];
          nr[z * n + x] = this.rebound[si];
        }
        if(this.wet[si] > 0){
          nw[z * n + x] = this.wet[si];
          ns[z * n + x] = this.dryS[si];
        }
      }
    }
    this.depth = nd; this.rebound = nr; this.wet = nw; this.dryS = ns;
    this.originX += dx * this.cellM;
    this.originZ += dz * this.cellM;
    this._dirty = true;
  };

  //Stamp one contact event. Needs evt.movement (the resolved surface movement the
  //ground query carried) and evt.profile; kinds without a print (rise/wade) no-op.
  //Returns true when anything was printed (a dent, water, or both).
  ImpressionField.prototype.stamp = function(evt){
    var MV = ALand.core && ALand.core.movement;
    if(!evt || !evt.profile) return false;
    var kind = evt.kind;
    var print = evt.print && typeof evt.print === 'object' ? evt.print : null;
    if(kind === 'step' && evt.print === false) return false;   //the avatar sends its own 'footprint'
    if(kind === 'footprint'){
      if(!print) return false;
      kind = 'step';
    }
    var mov = evt.movement;
    var soft = !!(MV && mov && mov.squish > 0 && mov.reboundTimeS > 0);
    var depth0 = soft ? MV.sinkFor(mov, evt.profile) * mov.squish : 0;
    if(!(depth0 > 0.001)) soft = false;

    //A wet sole leaves water where it bears, rigid ground included — but not in water (the
    //ground is wet already) nor where the ground soaks the feet itself (mud, a puddle row).
    var wetAmt = 0;
    if(print && kind === 'step' && print.sole && +print.wet > 0.02){
      var inWater = evt.water && evt.water.depth > 0.005;
      var groundWet = mov && mov.wetnessRate >= 0.3;
      if(!inWater && !groundWet) wetAmt = Math.min(1, +print.wet);
    }
    if(!soft && !(wetAmt > 0)) return false;

    var prof = evt.profile;
    var rebound = soft ? this._hold(mov.reboundTimeS) : 0;
    var depth = Math.min(depth0, (mov && mov.maxSinkM) || depth0);

    if(kind === 'step' && print && print.sole){
      var px = isFinite(print.x) ? +print.x : evt.x, pz = isFinite(print.z) ? +print.z : evt.z;
      var yaw = isFinite(print.yawRad) ? +print.yawRad : (evt.yawRad || 0);
      //how far the outline sinks in instead of only the bearing parts: all of it by 8 cm
      var deepK = Math.max(0, Math.min(1, depth / 0.08));
      //porous ground (it dents) drinks the water in and stays dark longer than stone
      var dry = this.wetDryS * (soft ? 1.6 : 1);
      if(evt.stealth) depth *= 0.8;
      return this._stampSole(px, pz, yaw, print.sole, soft ? depth : 0, rebound, deepK, wetAmt, dry);
    }
    if(!soft) return false;

    var lenM, widM;
    if(kind === 'step'){
      lenM = prof.footLenM || 0.26; widM = prof.footWidthM || 0.10;
    } else if(kind === 'land'){
      lenM = (prof.footLenM || 0.26) * 1.6; widM = (prof.capsuleRadiusM || 0.3) * 2;
      depth *= Math.min(3, (evt.impactMS || 3) / 3);
    } else if(kind === 'sit'){
      lenM = 0.45; widM = 0.35; depth *= 0.5;
    } else if(kind === 'slide' || kind === 'tumble'){
      //A tumble churns wider and deeper than a feet-first slide — the whole body hits.
      var sp = evt.velocity ? Math.hypot(evt.velocity.x, evt.velocity.z) : 1;
      lenM = Math.min(2.5, 0.6 + sp * 0.3);
      widM = (prof.capsuleRadiusM || 0.3) * (kind === 'tumble' ? 2.4 : 1.6);
      depth *= kind === 'tumble' ? 0.9 : 0.6;
    } else return false;

    this._stampEllipse(evt.x, evt.z, lenM / 2, widM / 2, evt.yawRad || 0,
                       Math.min(depth, mov.maxSinkM || depth), rebound);
    return true;
  };

  //A material's rebound, capped by maxHoldS (0 = uncapped).
  ImpressionField.prototype._hold = function(reboundS){
    return this.maxHoldS > 0 && reboundS > this.maxHoldS ? this.maxHoldS : reboundS;
  };

  //Bilinear read of a sole grid at fractional (col, row); 0 off the grid.
  function soleAt(arr, cols, rows, c, r){
    if(!arr || c < -0.5 || r < -0.5 || c > cols - 0.5 || r > rows - 0.5) return 0;
    c = Math.max(0, Math.min(cols - 1, c)); r = Math.max(0, Math.min(rows - 1, r));
    var c0 = Math.floor(c), r0 = Math.floor(r);
    var c1 = c0 + 1 < cols ? c0 + 1 : c0, r1 = r0 + 1 < rows ? r0 + 1 : r0;
    var fc = c - c0, fr = r - r0;
    var a = arr[r0 * cols + c0], b = arr[r0 * cols + c1], d = arr[r1 * cols + c0], e = arr[r1 * cols + c1];
    return (a + (b - a) * fc) * (1 - fr) + (d + (e - d) * fc) * fr;
  }
  ImpressionField.soleAt = soleAt;

  //The avatar's sole, laid at (wx, wz) heading `yaw` (A-Frame: forward = (−sin, −cos)).
  //Dent: depth · mix(press, cover, deepK), max-combined. Water: wetAmt where the sole bears.
  ImpressionField.prototype._stampSole = function(wx, wz, yaw, sole, depth, reboundS, deepK, wetAmt, dryS){
    var cols = sole.cols | 0, rows = sole.rows | 0, cm = +sole.cellM;
    if(!(cols > 0 && rows > 0 && cm > 0) || !sole.press) return false;
    var oR = +sole.originRightM || 0, oF = +sole.originFwdM || 0;
    var fx = -Math.sin(yaw), fz = -Math.cos(yaw);       //forward
    var rx = Math.cos(yaw), rz = -Math.sin(yaw);        //right
    //the grid's world bounding box, from its four corners
    var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for(var k = 0; k < 4; k++){
      var cr = oR + ((k & 1) ? cols * cm : 0), cf = oF + ((k & 2) ? rows * cm : 0);
      var X = wx + rx * cr + fx * cf, Z = wz + rz * cr + fz * cf;
      if(X < minX) minX = X; if(X > maxX) maxX = X;
      if(Z < minZ) minZ = Z; if(Z > maxZ) maxZ = Z;
    }
    var n = this.n, cellM = this.cellM;
    var gx0 = Math.floor((minX - this.originX) / cellM), gx1 = Math.ceil((maxX - this.originX) / cellM);
    var gz0 = Math.floor((minZ - this.originZ) / cellM), gz1 = Math.ceil((maxZ - this.originZ) / cellM);
    if(gx1 < 0 || gz1 < 0 || gx0 >= n || gz0 >= n) return false;
    gx0 = Math.max(0, gx0); gz0 = Math.max(0, gz0);
    gx1 = Math.min(n - 1, gx1); gz1 = Math.min(n - 1, gz1);
    var press = sole.press, cover = sole.cover || sole.press;
    var any = false;
    for(var gz = gz0; gz <= gz1; gz++){
      for(var gx = gx0; gx <= gx1; gx++){
        var dx = this.originX + (gx + 0.5) * cellM - wx;
        var dz = this.originZ + (gz + 0.5) * cellM - wz;
        var lr = dx * rx + dz * rz, lf = dx * fx + dz * fz;
        var c = (lr - oR) / cm - 0.5, r = (lf - oF) / cm - 0.5;
        var p = soleAt(press, cols, rows, c, r);
        var q = deepK > 0 ? soleAt(cover, cols, rows, c, r) : 0;
        var i = gz * n + gx;
        if(depth > 0){
          var d = depth * (p + (Math.max(p, q) - p) * deepK);
          if(d > this.depth[i]){ this.depth[i] = d; this.rebound[i] = reboundS; any = true; }
        }
        if(wetAmt > 0 && p > 0.3){
          var t = Math.min(1, (p - 0.3) / 0.45);
          var w = wetAmt * t * t * (3 - 2 * t);
          if(w > this.wet[i]){ this.wet[i] = w; this.dryS[i] = dryS; any = true; }
        }
      }
    }
    if(any) this._dirty = true;
    return any;
  };

  ImpressionField.prototype._stampEllipse = function(wx, wz, halfL, halfW, yaw, depth, reboundS){
    var n = this.n, cellM = this.cellM;
    var r = Math.max(halfL, halfW);
    var gx0 = Math.floor((wx - r - this.originX) / cellM), gx1 = Math.ceil((wx + r - this.originX) / cellM);
    var gz0 = Math.floor((wz - r - this.originZ) / cellM), gz1 = Math.ceil((wz + r - this.originZ) / cellM);
    if(gx1 < 0 || gz1 < 0 || gx0 >= n || gz0 >= n) return;
    gx0 = Math.max(0, gx0); gz0 = Math.max(0, gz0);
    gx1 = Math.min(n - 1, gx1); gz1 = Math.min(n - 1, gz1);
    var c = Math.cos(-yaw), s = Math.sin(-yaw);
    for(var gz = gz0; gz <= gz1; gz++){
      for(var gx = gx0; gx <= gx1; gx++){
        var dx = this.originX + (gx + 0.5) * cellM - wx;
        var dz = this.originZ + (gz + 0.5) * cellM - wz;
        //Stride direction (yaw) is the print's LONG axis (local z-forward).
        var lx = dx * c - dz * s, lz = dx * s + dz * c;
        var q = (lx / halfW) * (lx / halfW) + (lz / halfL) * (lz / halfL);
        if(q >= 1) continue;
        //Soft-bottomed print: full depth at the centre, smooth to the rim.
        var t = 1 - q;
        var d = depth * t * t * (3 - 2 * t);
        var i = gz * n + gx;
        if(d > this.depth[i]){                  //max-combine: heavier presses deepen
          this.depth[i] = d;
          this.rebound[i] = reboundS;
        }
      }
    }
    this._dirty = true;
  };

  //Material relaxation — call with wall-clock dt (any cadence; internally batched to
  //4 Hz so idle frames cost nothing).
  ImpressionField.prototype.tick = function(dt){
    this._relaxAcc += dt;
    if(this._relaxAcc < 0.25) return false;
    var step = this._relaxAcc;
    this._relaxAcc = 0;
    var changed = false;
    for(var i = 0; i < this.depth.length; i++){
      var d = this.depth[i];
      if(d <= 0) continue;
      var r = this.rebound[i];
      if(!(r > 0)) continue;                     //infinite hold would be r → ∞; 0 = rigid
      d *= Math.exp(-step / r);
      if(d < 0.002){ d = 0; this.rebound[i] = 0; }
      this.depth[i] = d;
      changed = true;
    }
    for(var j = 0; j < this.wet.length; j++){
      var w = this.wet[j];
      if(w <= 0) continue;
      w *= Math.exp(-step / (this.dryS[j] > 0 ? this.dryS[j] : this.wetDryS));
      if(w < 0.01){ w = 0; this.dryS[j] = 0; }
      this.wet[j] = w;
      changed = true;
    }
    if(changed) this._dirty = true;
    return changed;
  };

  //The upload buffer: R = depth (m), G = wetness (0..1), interleaved.
  ImpressionField.prototype.packRG = function(){
    var N = this.n * this.n;
    if(!this._rg || this._rg.length !== N * 2) this._rg = new Float32Array(N * 2);
    var rg = this._rg, d = this.depth, w = this.wet;
    for(var i = 0; i < N; i++){ rg[2 * i] = d[i]; rg[2 * i + 1] = w[i]; }
    return rg;
  };

  //Browser layer: keep a THREE.DataTexture in sync. Returns the texture (or null
  //headless). The director pushes the window uniforms each frame.
  ImpressionField.prototype.ensureTexture = function(){
    if(typeof THREE === 'undefined') return null;
    if(!this.texture){
      this.texture = new THREE.DataTexture(this.packRG(), this.n, this.n,
        THREE.RGFormat, THREE.FloatType);
      this._dirty = false;
      this.texture.minFilter = THREE.LinearFilter;
      this.texture.magFilter = THREE.LinearFilter;
      this.texture.wrapS = THREE.ClampToEdgeWrapping;
      this.texture.wrapT = THREE.ClampToEdgeWrapping;
    }
    if(this._dirty){
      this.texture.image.data = this.packRG();
      this.texture.needsUpdate = true;
      this._dirty = false;
    }
    return this.texture;
  };

  ALand.runtime.terrain.ImpressionField = ImpressionField;
  if(typeof module !== 'undefined' && module.exports) module.exports = ImpressionField;
})();
