//BrushEngine — the shared core every paint tool runs on.
//
//A tool kernel answers exactly one question: "given the brush weight and the
//surrounding terrain, what should this one pixel become?" The engine owns
//everything else, once, for all tools:
//
//  * footprint traversal — which cached tiles, across which LODs, and which
//    pixels within each, fall under the brush circle (reused from the proven
//    applyHeightBrush math);
//  * falloff — smoothstep brush weight, 1 at centre → 0 at the radius;
//  * snapshot — a pre-stroke, LOD-0-resolution read window over the brush bbox,
//    so neighbourhood tools (smooth) and aggregate tools (flatten) read a stable
//    source that this stroke's own writes can't bias;
//  * undo capture — before/after typed-array patches per affected tile, wrapped
//    in one composite command the editor pushes onto its history;
//  * propagation — texture.needsUpdate, save-dirty tracking (via the field), and
//    worldAuthority invalidation so subscribers see the change.
//
//Tools never touch tiles, textures, history, or the director. See the kernel
//contract in registry.js and the canonical example in raise.js.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

//Smoothstep brush weight for a squared distance inside a squared radius.
//Shared so tools and any external caller evaluate falloff identically.
ALand.runtime.tools.smoothstepFalloff = function(d2, radiusSq){
  if(d2 >= radiusSq) return 0;
  var t = 1 - d2 / radiusSq;
  return t * t * (3 - 2 * t);
};

//Brush-tip weight with a HARDNESS knob (0 = soft round, 1 = hard disc). The tip
//selected in the editor's Brush Tip picker resolves to a hardness here. hardness
//0 falls through to the original soft smoothstep (so every tool that doesn't pick
//a tip is byte-for-byte unchanged); above 0 it adds a flat core of normalized
//radius `hardness` and a smoothstep shoulder from there to the rim. (Imported /
//image-alpha tips are a later, separate path — see the brush-tip discussion.)
ALand.runtime.tools.brushFalloff = function(d2, radiusSq, hardness){
  if(d2 >= radiusSq) return 0;
  if(!(hardness > 0)) return ALand.runtime.tools.smoothstepFalloff(d2, radiusSq);
  var nd = Math.sqrt(d2 / radiusSq);     //normalized distance 0(centre)→1(rim)
  if(nd <= hardness) return 1;           //flat core
  var t = 1 - (nd - hardness) / (1 - hardness);
  return t * t * (3 - 2 * t);            //smoothstep shoulder → 0 at rim
};

//Unified per-pixel brush weight. If the stroke carries an IMPORTED tip (stroke.tip,
//a BrushTip), the weight is sampled from its image at this brush-local offset;
//otherwise it falls through to the procedural soft/hard falloff. One call site for
//both, so every tool kernel and the journal pass get imported tips for free.
ALand.runtime.tools.tipWeight = function(stroke, dx, dz, d2, radiusSq){
  if(stroke.tip){
    //Rotate the brush-local offset by this dab's tip rotation (cos/sin baked once
    //per stroke), so scatter brushes stamp at varied angles without per-pixel trig.
    var c = stroke._tipCos, s = stroke._tipSin;
    if(c === undefined){ c = 1; s = 0; }
    return stroke.tip.weight(dx * c - dz * s, dx * s + dz * c, stroke.radius);
  }
  return ALand.runtime.tools.brushFalloff(d2, radiusSq, stroke.hardness);
};

ALand.runtime.tools.BrushEngine = function(director){
  this.director = director;
};

//Apply one brush stroke (one pointer-down / drag-step).
//  opts = { tool, field, worldX, worldZ, radius, strength, invert, params }
//    tool     : registered kernel object
//    field    : a Field adapter (HeightField / SplatField)
//    strength : NORMALIZED base strength [0,1] (NOT byte units)
//    invert   : truthy → sign = -1 (lower / subtract)
//    params   : tool-specific UI params, merged over tool.params defaults
//Returns a composite command { undo, redo, tilesTouched } or null if nothing
//changed / not ready / off-terrain.
ALand.runtime.tools.BrushEngine.prototype.applyStroke = function(opts){
  var director = this.director;
  if(!director._ready) return null;
  var tool = opts.tool, field = opts.field;
  if(!tool || !field) return null;
  var radius = opts.radius;
  if(!(radius > 0)) return null;

  var src = director.heightSource;
  var tileSize = src.tileSize;
  var tileMath = ALand.core.tileMath;
  var radiusSq = radius * radius;
  var worldX = opts.worldX, worldZ = opts.worldZ;

  var vRange = director.mapJson.bounds.verticalRange || [0, 1];

  //Merge tool defaults with caller-supplied params (caller wins).
  var params = {};
  if(tool.params) for(var dk in tool.params){ if(tool.params.hasOwnProperty(dk)) params[dk] = tool.params[dk]; }
  if(opts.params) for(var pk in opts.params){ if(opts.params.hasOwnProperty(pk)) params[pk] = opts.params[pk]; }

  //--- Pre-stroke LOD-0 snapshot window over the brush bbox -------------------
  var snapshot = this._buildSnapshot(field, worldX, worldZ, radius, tileSize, vRange);

  var stroke = {
    worldX: worldX, worldZ: worldZ,
    radius: radius, radiusSq: radiusSq,
    strength: opts.strength,
    sign: opts.invert ? -1 : 1,
    verticalOffset: vRange[0],
    verticalScale: vRange[1] - vRange[0],
    params: params,
    snapshot: snapshot,
    field: field.name
  };
  //Clone tool: a FROZEN, full-resolution copy of the source region (built once
  //per drag by the editor via buildCloneSource and passed in here), plus the
  //source anchor point. The kernel maps its footprint onto this snapshot, so
  //Clone copies real relief and never reads the live heightmap it's editing.
  stroke.cloneSource    = opts.cloneSource || null;
  stroke.sourceSnapshot = opts.cloneSourceSnapshot || null;
  //Brush-tip hardness (0 soft → 1 hard) from the selected tip; shapes the falloff.
  stroke.hardness = opts.hardness || 0;
  //Imported tip (BrushTip) for this stroke, if one is selected; overrides hardness.
  stroke.tip = opts.tip || null;
  //Per-dab tip rotation (radians). The editor jitters this for scatter brushes so
  //consecutive stamps along a drag don't read as one repeated stencil. Baked to
  //cos/sin once here; tipWeight rotates each sampled offset by it.
  stroke.tipRotation = opts.tipRotation || 0;
  stroke._tipCos = Math.cos(stroke.tipRotation);
  stroke._tipSin = Math.sin(stroke.tipRotation);
  if(typeof tool.prepare === 'function') tool.prepare(stroke);

  //--- Authoritative LOD-0 journal pass --------------------------------------
  //Record this stroke into the director's edit journal at LOD-0 granularity,
  //BEFORE the live paint loop runs (so any cached LOD-0 tile is still pristine
  //here and the journalled value matches what the loop will paint). The journal
  //is what makes edits survive streaming: tiles that aren't cached yet still get
  //the edit re-applied the moment they decode (TerrainDirector._applyHeightJournal-
  //ToTile). Height only — splat coherence is a separate field/seam. Returns a
  //_HeightJournalPatch (or null) added to the composite command for undo/redo.
  var journalPatch = (field.name === 'height')
    ? this._recordJournalLod0(field, tool, stroke, params, worldX, worldZ, radius, radiusSq, tileSize)
    : null;

  //--- Footprint traversal: every cached LOD tile under the brush -------------
  //Paint LOD 0 (the saved source) AND every coarser cached LOD that overlaps,
  //so the live render stays correct at every distance without a mip-regen step.
  //Each touched tile contributes one before/after patch to the composite command.
  var subPatches = [];
  var tilesTouched = 0;

  for(var lod = 0; lod <= src.maxLod; lod++){
    var lodWorldSize = tileSize * (1 << lod);
    var worldPerPixel = lodWorldSize / (tileSize - 1);

    var minTx = Math.floor((worldX - radius) / lodWorldSize);
    var maxTx = Math.floor((worldX + radius) / lodWorldSize);
    var minTy = Math.floor((worldZ - radius) / lodWorldSize);
    var maxTy = Math.floor((worldZ + radius) / lodWorldSize);

    for(var ty = minTy; ty <= maxTy; ty++){
      for(var tx = minTx; tx <= maxTx; tx++){
        var id = tileMath.tileId(lod, tx, ty);
        var tile = field.cache.get(id);
        if(!tile) continue;

        var originX = tx * lodWorldSize;
        var originZ = ty * lodWorldSize;

        var pxMin = Math.max(0, Math.floor((worldX - radius - originX) / worldPerPixel));
        var pxMax = Math.min(tileSize - 1, Math.ceil((worldX + radius - originX) / worldPerPixel));
        var pyMin = Math.max(0, Math.floor((worldZ - radius - originZ) / worldPerPixel));
        var pyMax = Math.min(tileSize - 1, Math.ceil((worldZ + radius - originZ) / worldPerPixel));
        if(pxMax < pxMin || pyMax < pyMin) continue;

        var bbox = {x: pxMin, y: pyMin, w: pxMax - pxMin + 1, h: pyMax - pyMin + 1};
        var before = field.copyRegion(tile, bbox);
        var dirty = false;

        for(var py = pyMin; py <= pyMax; py++){
          var pwz = originZ + py * worldPerPixel;
          var dz = pwz - worldZ;
          var dz2 = dz * dz;
          if(dz2 > radiusSq) continue;
          var rowBase = py * tileSize;
          for(var px = pxMin; px <= pxMax; px++){
            var pwx = originX + px * worldPerPixel;
            var dx = pwx - worldX;
            var d2 = dx * dx + dz2;
            if(d2 > radiusSq) continue;

            var i = rowBase + px;
            var falloff = ALand.runtime.tools.tipWeight(stroke, dx, dz, d2, radiusSq);
            var newVal = tool.value({
              current: field.read(tile, i),
              worldX: pwx, worldZ: pwz,
              falloff: falloff,
              strength: stroke.strength,
              sign: stroke.sign,
              params: params,
              stroke: stroke
            });
            if(newVal < 0) newVal = 0; else if(newVal > 1) newVal = 1;
            field.write(tile, i, newVal);
            dirty = true;
          }
        }

        if(!dirty) continue;
        var after = field.copyRegion(tile, bbox);
        tile.texture.needsUpdate = true;
        field.markModified(id, lod);
        director.worldAuthority.invalidateTile(lod, tx, ty, 'paint');
        subPatches.push(new ALand.runtime.tools._FieldTilePatch(field, director, tile, id, lod, tx, ty, bbox, before, after));
        tilesTouched++;
      }
    }
  }

  //The journal patch rides in the same composite so Ctrl-Z reverts both the
  //live tiles AND the journal (otherwise an undone hill would re-appear the next
  //time its tile streamed back in). It's pushed even if tilesTouched is 0 — the
  //journal can hold edits to LOD-0 tiles that aren't cached yet, which is exactly
  //the from-afar case this whole mechanism exists for.
  if(journalPatch) subPatches.push(journalPatch);
  if(subPatches.length === 0) return null;
  return new ALand.runtime.tools._CompositeCommand(subPatches, tilesTouched);
};

//Record the stroke into the director's LOD-0 edit journal. Mirrors the lod===0
//iteration of the footprint loop, but reads `current` from the pristine cached
//tile when present (this runs before the live loop writes) and falls back to the
//pre-stroke snapshot when the LOD-0 tile isn't streamed yet — so the journalled
//value is correct regardless of what's cached. Returns a _HeightJournalPatch
//capturing before/after for every touched LOD-0 texel, or null if none.
ALand.runtime.tools.BrushEngine.prototype._recordJournalLod0 = function(field, tool, stroke, params, worldX, worldZ, radius, radiusSq, tileSize){
  var director = this.director;
  var tileMath = ALand.core.tileMath;
  var snapshot = stroke.snapshot;
  var lodWorldSize = tileSize;                       //LOD 0
  var worldPerPixel = lodWorldSize / (tileSize - 1);

  var minTx = Math.floor((worldX - radius) / lodWorldSize);
  var maxTx = Math.floor((worldX + radius) / lodWorldSize);
  var minTy = Math.floor((worldZ - radius) / lodWorldSize);
  var maxTy = Math.floor((worldZ + radius) / lodWorldSize);

  var entries = [];
  for(var ty = minTy; ty <= maxTy; ty++){
    for(var tx = minTx; tx <= maxTx; tx++){
      var id = tileMath.tileId(0, tx, ty);
      var tile = field.cache.get(id);
      var originX = tx * lodWorldSize, originZ = ty * lodWorldSize;

      var pxMin = Math.max(0, Math.floor((worldX - radius - originX) / worldPerPixel));
      var pxMax = Math.min(tileSize - 1, Math.ceil((worldX + radius - originX) / worldPerPixel));
      var pyMin = Math.max(0, Math.floor((worldZ - radius - originZ) / worldPerPixel));
      var pyMax = Math.min(tileSize - 1, Math.ceil((worldZ + radius - originZ) / worldPerPixel));
      if(pxMax < pxMin || pyMax < pyMin) continue;

      for(var py = pyMin; py <= pyMax; py++){
        var pwz = originZ + py * worldPerPixel;
        var dz = pwz - worldZ, dz2 = dz * dz;
        if(dz2 > radiusSq) continue;
        for(var px = pxMin; px <= pxMax; px++){
          var pwx = originX + px * worldPerPixel;
          var dx = pwx - worldX, d2 = dx * dx + dz2;
          if(d2 > radiusSq) continue;

          var i = py * tileSize + px;
          var current = tile ? field.read(tile, i) : snapshot.sample(pwx, pwz);
          var falloff = ALand.runtime.tools.tipWeight(stroke, dx, dz, d2, radiusSq);
          var newVal = tool.value({
            current: current, worldX: pwx, worldZ: pwz,
            falloff: falloff, strength: stroke.strength, sign: stroke.sign,
            params: params, stroke: stroke
          });
          if(newVal < 0) newVal = 0; else if(newVal > 1) newVal = 1;

          //Store the DELTA this stroke applied. Additive sculpts (raise/lower/
          //noise/stamp/ridge) yield a base-independent delta, so it lands
          //correctly on the real LOD-0 tile whenever it streams in — even though
          //`current` here is only a coarse estimate when LOD 0 isn't cached yet.
          var delta = newVal - current;
          if(delta > -1e-7 && delta < 1e-7) continue;
          entries.push({id: id, x: tx, y: ty, texel: i, delta: delta});
          director.addHeightJournalDelta(id, tx, ty, i, tileSize, tileSize, delta);
          field.markModified(id, 0);
        }
      }
    }
  }

  if(entries.length === 0) return null;
  return new ALand.runtime.tools._HeightJournalPatch(director, tileSize, entries);
};

//Build a pre-stroke read window at LOD-0 resolution covering the brush bbox.
//Exposes sample(wx,wz) (nearest, edge-clamped) plus mean/min/max over the cells
//actually inside the brush circle. Cells with no cached LOD-0 tile are skipped
//for the aggregates and read back the nearest valid value via sample().
ALand.runtime.tools.BrushEngine.prototype._buildSnapshot = function(field, worldX, worldZ, radius, tileSize, vRange){
  var tileMath = ALand.core.tileMath;
  var step = tileSize / (tileSize - 1);           //LOD-0 world units per texel
  var originX = worldX - radius;
  var originZ = worldZ - radius;
  var gridW = Math.max(1, Math.ceil((2 * radius) / step) + 1);
  var grid = new Float32Array(gridW * gridW);
  var valid = new Uint8Array(gridW * gridW);

  var sum = 0, count = 0, mn = Infinity, mx = -Infinity;
  var radiusSq = radius * radius;
  for(var gz = 0; gz < gridW; gz++){
    var wz = originZ + gz * step;
    for(var gx = 0; gx < gridW; gx++){
      var wx = originX + gx * step;
      var tp = tileMath.worldToTile(wx, wz, 0, tileSize);
      var tile = field.cache.get(tileMath.tileId(0, tp.x, tp.y));
      var gi = gz * gridW + gx;
      if(!tile){ continue; }
      var b = tileMath.tileBounds(tp.x, tp.y, 0, tileSize);
      var u = (wx - b.minX) / (b.maxX - b.minX);
      var v = (wz - b.minZ) / (b.maxZ - b.minZ);
      var px = Math.min(tile.width - 1, Math.max(0, Math.round(u * (tile.width - 1))));
      var py = Math.min(tile.height - 1, Math.max(0, Math.round(v * (tile.height - 1))));
      var val = field.read(tile, py * tile.width + px);
      grid[gi] = val; valid[gi] = 1;
      var ddx = wx - worldX, ddz = wz - worldZ;
      if(ddx * ddx + ddz * ddz <= radiusSq){
        sum += val; count++;
        if(val < mn) mn = val;
        if(val > mx) mx = val;
      }
    }
  }

  var mean = count > 0 ? sum / count : 0;
  if(count === 0){ mn = 0; mx = 0; }

  return {
    worldPerPixel: step,
    mean: mean, min: mn, max: mx,
    //Nearest valid sample, edge-clamped. Falls back to mean for cells that had
    //no cached tile so neighbourhood maths never reads a spurious 0.
    sample: function(wx, wz){
      var gx = Math.round((wx - originX) / step);
      var gz = Math.round((wz - originZ) / step);
      if(gx < 0) gx = 0; else if(gx >= gridW) gx = gridW - 1;
      if(gz < 0) gz = 0; else if(gz >= gridW) gz = gridW - 1;
      var gi = gz * gridW + gx;
      return valid[gi] ? grid[gi] : mean;
    }
  };
};

//Build a FROZEN, bilinear, best-resolution sampler over a square region centred
//on (cx,cz) spanning ±(radius+pad). Reads the director's decoded heightfield ONCE
//(now, at call time) into a private grid, so the Clone tool copies a stable source
//even as the stroke edits live tiles — and bilinear interpolation gives smooth
//relief instead of the blocky near-constant that nearest-at-coarse-LOD produced.
//Grid dimension is capped (MAX_DIM) so a huge brush doesn't explode the sample
//count: the step grows instead, which is fine because a big brush copies big
//features. Returns { sample(wx,wz) → normalized [0,1] }. Editor calls this once
//per clone drag and hands the result back through opts.cloneSourceSnapshot.
ALand.runtime.tools.BrushEngine.prototype.buildCloneSource = function(cx, cz, radius){
  var director = this.director;
  var vRange = (director.mapJson && director.mapJson.bounds.verticalRange) || [0, 1];
  var span = (vRange[1] - vRange[0]) || 1;
  var pad = radius + 2;
  var MAX_DIM = 128;
  var step = Math.max(1, (2 * pad) / MAX_DIM);
  var n = Math.max(2, Math.ceil((2 * pad) / step) + 1);
  var originX = cx - pad, originZ = cz - pad;
  var grid = new Float32Array(n * n);
  for(var gz = 0; gz < n; gz++){
    var wz = originZ + gz * step;
    for(var gx = 0; gx < n; gx++){
      var wx = originX + gx * step;
      grid[gz * n + gx] = (director.getHeightAt(wx, wz) - vRange[0]) / span;
    }
  }
  return {
    sample: function(wx, wz){
      var fx = (wx - originX) / step, fz = (wz - originZ) / step;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var x0 = Math.floor(fx), z0 = Math.floor(fz);
      var x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var a = grid[z0 * n + x0], b = grid[z0 * n + x1];
      var c = grid[z1 * n + x0], d = grid[z1 * n + x1];
      return a * (1 - tx) * (1 - tz) + b * tx * (1 - tz) +
             c * (1 - tx) * tz       + d * tx * tz;
    }
  };
};

//--- internal command types ---------------------------------------------------

//One tile's before/after patch. Acts as the PaintCommand "image" (writeRegion)
//and re-fires the live-update side effects on undo/redo so save state and
//subscribers stay consistent with what's on screen.
ALand.runtime.tools._FieldTilePatch = function(field, director, tile, id, lod, x, y, bbox, before, after){
  this.field = field; this.director = director; this.tile = tile;
  this.id = id; this.lod = lod; this.x = x; this.y = y;
  this.bbox = bbox; this.before = before; this.after = after;
};
ALand.runtime.tools._FieldTilePatch.prototype._apply = function(pixels){
  this.field.writeRegion(this.tile, this.bbox, pixels);   //sets needsUpdate
  this.field.markModified(this.id, this.lod);
  this.director.worldAuthority.invalidateTile(this.lod, this.x, this.y, 'paint');
};
ALand.runtime.tools._FieldTilePatch.prototype.undo = function(){ this._apply(this.before); };
ALand.runtime.tools._FieldTilePatch.prototype.redo = function(){ this._apply(this.after); };

//One stroke's contribution to the LOD-0 edit journal. Undo/redo only mutate the
//journal Map (the source of truth for tiles that stream in LATER); the live,
//currently-cached tiles are reverted exactly by the sibling _FieldTilePatches in
//the same composite. So after Ctrl-Z a hill vanishes from the visible mesh (tile
//patches) AND won't resurrect when its tile re-streams (this patch).
ALand.runtime.tools._HeightJournalPatch = function(director, tileSize, entries){
  this.director = director; this.tileSize = tileSize; this.entries = entries;
};
ALand.runtime.tools._HeightJournalPatch.prototype._apply = function(sign){
  var d = this.director, ts = this.tileSize, e = this.entries;
  for(var k = 0; k < e.length; k++){
    var en = e[k];
    d.addHeightJournalDelta(en.id, en.x, en.y, en.texel, ts, ts, en.delta * sign);
  }
};
//Undo subtracts this stroke's deltas back out of the journal; redo adds them in.
ALand.runtime.tools._HeightJournalPatch.prototype.undo = function(){ this._apply(-1); };
ALand.runtime.tools._HeightJournalPatch.prototype.redo = function(){ this._apply(1); };

//A stroke can touch several tiles across LODs; the editor's history sees them as
//one undoable unit.
ALand.runtime.tools._CompositeCommand = function(patches, tilesTouched){
  this.patches = patches;
  this.tilesTouched = tilesTouched;
};
ALand.runtime.tools._CompositeCommand.prototype.undo = function(){
  for(var i = 0; i < this.patches.length; i++) this.patches[i].undo();
};
ALand.runtime.tools._CompositeCommand.prototype.redo = function(){
  for(var i = 0; i < this.patches.length; i++) this.patches[i].redo();
};
