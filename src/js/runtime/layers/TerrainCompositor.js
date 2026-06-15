//TerrainCompositor — folds the terrain layer stack into the live render heightfield.
//
//Model: the displayed terrain is the deterministic replay of every VISIBLE terrain op,
//in global action order, over the pristine base. That makes the heightfield a pure
//function of the op logs — so hiding a layer (drop its ops), changing opacity (scale its
//strength), or deleting an op all just trigger a recompute: reset to base, then replay.
//
//"Base" is captured directly: the BrushEngine fires director._onTilePreEdit the first
//time any stroke touches a tile, and the editor snapshots that tile's pristine data into
//director._compBase (see layer-bridge). Reset = restore those snapshots verbatim; the
//replay then re-paints the surviving ops through the real BrushEngine, rebuilding the
//live tiles + journal together. (Earlier journal-subtraction math was replaced by this
//snapshot restore — exact and noise-free.) Normal painting keeps its fast incremental
//path and never calls in here.
//
//Classic ES5. Operates on a director; the editor's layer-bridge supplies the op order.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.TerrainCompositor = {
    //Restore every tile that has a pristine snapshot back to base, then clear the
    //journal + modified set so the replay rebuilds them from scratch.
    resetHeightToBase: function(director){
      if(!director || !director._ready) return;
      var base = director._compBase;
      var cache = director.heightCache;
      if(base && cache){
        for(var key in base){
          if(!base.hasOwnProperty(key)) continue;
          var tile = cache.get(Number(key));
          if(tile && tile.data && tile.data.length === base[key].length){
            tile.data.set(base[key]);
            if(tile.texture) tile.texture.needsUpdate = true;
          }
        }
      }
      director._heightJournal.clear();
      if(director._modifiedHeightTiles) director._modifiedHeightTiles.clear();
    },

    //Full recompute with per-layer blend folding. `plan` is bottom-to-top:
    //  [{ layerId, blend, opacity, ops:[{op}] }]
    //Each layer is replayed in isolation over the base to get its absolute height, then
    //folded into the accumulator with its blend op + opacity. The result is written to
    //the live tiles and the journal is rebuilt (= result − base) so far/uncached tiles
    //compose correctly when they stream in.
    recompute: function(director, plan, ctx){
      if(!director || !director._ready) return;
      var cache = director.heightCache;
      if(!cache || !cache.map) return;

      //World scales for procedural masks (height needs vScale; slope needs both).
      var vr = (director.mapJson && director.mapJson.bounds && director.mapJson.bounds.verticalRange) || [0, 1];
      var vScale = vr[1] - vr[0];
      var tileSize = director.heightSource ? director.heightSource.tileSize : 256;

      //base = pristine (restore snapshots); acc starts at base.
      this.resetHeightToBase(director);
      var base = {}, acc = {};
      cache.map.forEach(function(e, id){ base[id] = e.tile.data.slice(); acc[id] = e.tile.data.slice(); });

      for(var k = 0; k < plan.length; k++){
        var layer = plan[k];
        this.resetHeightToBase(director);                 //live tiles = base
        director._coverageAccum = {};                     //collect this layer's soft mask
        L.LayerReplay.replay(director, layer.ops, ctx);   //live tiles = base + this layer
        var cov = director._coverageAccum; director._coverageAccum = null;
        var blend = L.normalizeBlend(layer.blend), op = (layer.opacity != null ? layer.opacity : 1);
        var mspec = L.normalizeMask(layer.mask);
        cache.map.forEach(function(e, id){
          var lv = e.tile.data, b = base[id], a = acc[id];
          if(!a || !b || lv.length !== a.length) return;
          var cb = cov[id];
          //Procedural mask gates this layer per texel, read from the underlying surface
          //(`a`, the accumulation below) BEFORE this layer writes into it.
          var msk = null;
          if(L.maskActive(mspec)){
            var t = e.tile, spacing = tileSize * Math.pow(2, t.lod) / (t.width > 1 ? (t.width - 1) : 1);
            msk = L.LayerMask.compute(mspec, a, { width: t.width, height: t.height, spacingWorld: spacing, vScale: vScale });
          }
          for(var i = 0; i < a.length; i++){
            var mw = msk ? msk[i] : 1;
            if(mw <= 0) continue;
            if(blend === 'add'){
              //Add: offset relief. The brush already feathered the delta, so no extra
              //coverage masking — just scale by opacity (and the procedural mask).
              var d = lv[i] - b[i];
              if(d !== 0){ var na = a[i] + d * op * mw; a[i] = na < 0 ? 0 : (na > 1 ? 1 : na); }
              continue;
            }
            //Absolute modes (replace/raise/lower) blend toward the layer's height by the
            //SOFT coverage mask × opacity × procedural mask, so edges feather instead of
            //cliffing. Where the layer didn't paint, coverage is 0 → transparent.
            var c = (cb ? cb[i] : (lv[i] !== b[i] ? 1 : 0)) * op * mw;
            if(c <= 0) continue;
            var v;
            if(blend === 'replace')    v = lv[i];
            else if(blend === 'raise') v = lv[i] > a[i] ? lv[i] : a[i];   //union: never sink below
            else if(blend === 'lower') v = lv[i] < a[i] ? lv[i] : a[i];   //clamp: never raise above
            else                       v = lv[i];
            var nv = a[i] + (v - a[i]) * c;
            a[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
          }
        });
      }

      //Commit acc → live tiles, rebuild journal from the composited delta.
      director._heightJournal.clear();
      if(director._modifiedHeightTiles) director._modifiedHeightTiles.clear();
      cache.map.forEach(function(e, id){
        var t = e.tile; if(acc[id]){ t.data.set(acc[id]); if(t.texture) t.texture.needsUpdate = true; }
      });
      _rebuildJournal(director, acc, base);
    }
  };

  //Rebuild the LOD-0 height journal from the composited delta (acc − base) so tiles
  //that stream in later get the composite via TerrainDirector._applyHeightJournalToTile.
  function _rebuildJournal(director, acc, base){
    director.heightCache.map.forEach(function(e, id){
      var t = e.tile; if(t.lod !== 0) return;
      var a = acc[id], b = base[id]; if(!a || !b) return;
      var w = t.width, h = t.height;
      for(var i = 0; i < a.length; i++){
        var d = a[i] - b[i];
        if(d > 1e-7 || d < -1e-7) director.addHeightJournalDelta(id, t.x, t.y, i, w, h, d);
      }
      if(director._modifiedHeightTiles) director._modifiedHeightTiles.add(id);
    });
  }
})();
