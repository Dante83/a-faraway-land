//LayerStack — the ordered tree of layers (groups + content), one per project.
//
//Stored as a FLAT array in DFS display order: each group header is immediately
//followed by its children, top group to bottom. Index 0 is the TOP of the panel.
//Composition is bottom-to-top, so the compositor walks content in REVERSE (the
//bottom-most visible layer is the base everything folds onto).
//
//Mutators (add/remove/duplicate/move/reparent) preserve the DFS invariant so the
//React panel can render the array directly. Pure data — no DOM, no runtime deps.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.LayerStack = function(layers){
    this.layers = layers || [];
  };
  var P = L.LayerStack.prototype;

  P.find = function(id){
    for(var i = 0; i < this.layers.length; i++) if(this.layers[i].id === id) return this.layers[i];
    return null;
  };
  P.indexOf = function(id){
    for(var i = 0; i < this.layers.length; i++) if(this.layers[i].id === id) return i;
    return -1;
  };

  //Direct children of a group, in display order.
  P.children = function(groupId){
    var out = [];
    for(var i = 0; i < this.layers.length; i++) if(this.layers[i].parentId === groupId) out.push(this.layers[i]);
    return out;
  };

  //Index just past the last child of `groupId` (where a new child is appended).
  P._endOfGroup = function(groupId){
    var gi = this.indexOf(groupId);
    if(gi < 0) return this.layers.length;
    var i = gi + 1;
    while(i < this.layers.length && this.layers[i].parentId === groupId) i++;
    return i;
  };

  //Insert a content layer at the TOP of its parent group (just under the header),
  //or a group/top-level layer at the very top of the panel. Returns the layer.
  P.add = function(layer, opts){
    opts = opts || {};
    if(layer.parentId){
      var gi = this.indexOf(layer.parentId);
      var at = (gi < 0) ? 0 : gi + 1;          //first child slot
      this.layers.splice(at, 0, layer);
    } else {
      this.layers.splice(opts.atIndex != null ? opts.atIndex : 0, 0, layer);
    }
    return layer;
  };

  //Remove a layer; removing a group removes its children too. Returns removed ids.
  P.remove = function(id){
    var layer = this.find(id);
    if(!layer) return [];
    var removed = [];
    if(L.isGroup(layer)){
      var kids = this.children(id);
      for(var k = 0; k < kids.length; k++) removed.push(kids[k].id);
    }
    removed.push(id);
    this.layers = this.layers.filter(function(l){ return removed.indexOf(l.id) < 0; });
    return removed;
  };

  //Deep-copy a layer (and a group's children) with fresh ids + re-tagged op logs,
  //inserted directly ABOVE the original block. Returns the new top-level copy.
  P.duplicate = function(id){
    var layer = this.find(id);
    if(!layer) return null;
    var idx = this.indexOf(id);
    var block = L.isGroup(layer) ? [layer].concat(this.children(id)) : [layer];

    //Map old id → new id so child parentId links survive the copy.
    var idMap = {};
    var copies = block.map(function(src){
      var data = L.serializeLayer(src);
      var newId = (data.kind || 'layer') + '-copy-' + ((Math.random() * 1e6) | 0);
      idMap[src.id] = newId;
      data.id = newId;
      if(src === layer) data.name = src.name + ' copy';
      //Re-tag ops to the new layer + give them fresh action numbers (replayable).
      data.opLog = (data.opLog || []).map(function(op){
        var c = {}; for(var key in op) c[key] = op[key];
        c.layerId = newId; c.action = L.nextActionNumber();
        return c;
      });
      return data;
    });
    copies.forEach(function(data){ if(data.parentId && idMap[data.parentId]) data.parentId = idMap[data.parentId]; });

    var built = copies.map(function(d){ return L.Layer(d); });
    var args = [idx, 0].concat(built);
    Array.prototype.splice.apply(this.layers, args);
    return built[0];
  };

  //Swap a layer with its previous (dir<0) or next (dir>0) SIBLING under the same
  //parent. Groups move as a whole block. No-op at an edge.
  P.move = function(id, dir){
    var layer = this.find(id);
    if(!layer) return false;
    var siblings = L.isGroup(layer)
      ? this.layers.filter(function(l){ return l.parentId === layer.parentId && (l.kind === 'group' || !l.parentId); })
      : this.children(layer.parentId);
    var pos = siblings.indexOf(layer);
    var swapWith = siblings[pos + (dir < 0 ? -1 : 1)];
    if(!swapWith) return false;
    this._swapBlocks(layer, swapWith);
    return true;
  };

  //Swap two sibling blocks in the flat array, preserving DFS order.
  P._swapBlocks = function(a, b){
    var blockOf = (function(self){ return function(l){
      return L.isGroup(l) ? [l].concat(self.children(l.id)) : [l];
    }; })(this);
    var aB = blockOf(a), bB = blockOf(b);
    var ai = this.indexOf(a.id), bi = this.indexOf(b.id);
    var first = ai < bi ? aB : bB, second = ai < bi ? bB : aB;
    var firstIdx = this.indexOf(first[0].id);
    //Remove both blocks then reinsert in swapped order at the first block's slot.
    var ids = first.concat(second).map(function(l){ return l.id; });
    this.layers = this.layers.filter(function(l){ return ids.indexOf(l.id) < 0; });
    var args = [firstIdx, 0].concat(second).concat(first);
    Array.prototype.splice.apply(this.layers, args);
  };

  //Drag-reorder: move a node's block to just before `targetId`. Same parent only
  //(sibling reorder) for now — cross-group/chunk drops are a future step. Returns bool.
  P.moveBefore = function(id, targetId){
    var a = this.find(id), b = this.find(targetId);
    if(!a || !b || a.id === b.id || a.parentId !== b.parentId) return false;
    var block = L.isGroup(a) ? [a].concat(this.children(a.id)) : [a];
    var ids = block.map(function(l){ return l.id; });
    this.layers = this.layers.filter(function(l){ return ids.indexOf(l.id) < 0; });
    var ti = this.indexOf(targetId);
    Array.prototype.splice.apply(this.layers, [ti, 0].concat(block));
    return true;
  };

  //Visible terrain layers in FOLD order (bottom of panel first = base). Group
  //visibility gates its children. Returns [{ layer, groupOpacity }].
  P.terrainFoldOrder = function(){
    var self = this;
    var content = [];
    for(var i = 0; i < this.layers.length; i++){
      var l = this.layers[i];
      if(l.kind !== 'terrain' || !l.visible) continue;
      var g = l.parentId ? self.find(l.parentId) : null;
      if(g && !g.visible) continue;
      content.push({ layer: l, groupOpacity: g ? g.opacity : 1 });
    }
    return content.reverse();   //bottom-to-top
  };

  //Visible texture layers in FOLD order (bottom of panel first = base). Mirrors
  //terrainFoldOrder; the compositor assigns each to a splat channel by this order.
  P.textureFoldOrder = function(){
    var self = this;
    var content = [];
    for(var i = 0; i < this.layers.length; i++){
      var l = this.layers[i];
      if(l.kind !== 'texture' || !l.visible) continue;
      var g = l.parentId ? self.find(l.parentId) : null;
      if(g && !g.visible) continue;
      content.push({ layer: l, groupOpacity: g ? g.opacity : 1 });
    }
    return content.reverse();   //bottom-to-top
  };

  P.toJSON = function(){
    return this.layers.map(function(l){ return L.serializeLayer(l); });
  };

  //Rebuild a stack from serialized layer array.
  L.LayerStack.fromJSON = function(arr){
    return new L.LayerStack((arr || []).map(function(d){ return L.Layer(d); }));
  };

  //The root chunk a node belongs to: walk parentId up to the root group, return its
  //`chunk` ('terrain'|'texture'|'objects'), or null.
  P.chunkOf = function(layer){
    var guard = 0;
    while(layer && guard++ < 64){
      if(layer.chunk) return layer.chunk;
      if(!layer.parentId) return null;
      layer = this.find(layer.parentId);
    }
    return null;
  };

  //Depth of a node (0 = root). Used for indentation + nested rendering.
  P.depthOf = function(layer){
    var d = 0, guard = 0;
    while(layer && layer.parentId && guard++ < 64){ d++; layer = this.find(layer.parentId); }
    return d;
  };

  //The default 3-chunk starter stack (base at the bottom of each group). The three
  //top-level groups are ROOT chunks: locked, undeletable, fixed icons.
  L.defaultStack = function(){
    function g(name, chunk){ return L.Layer({ kind: 'group', name: name, root: true, chunk: chunk }); }
    function t(name, opts){ opts = opts || {}; return L.Layer({ kind: 'terrain', name: name, parentId: opts.parent, isBase: opts.isBase, blend: opts.blend, opacity: opts.opacity }); }
    function tx(name, opts){ opts = opts || {}; return L.Layer({ kind: 'texture', name: name, parentId: opts.parent, opacity: opts.opacity, blend: opts.blend, isBase: opts.isBase, texture: opts.texture }); }
    function ob(name, opts){ opts = opts || {}; return L.Layer({ kind: 'objects', name: name, parentId: opts.parent }); }
    function pc(kind, name, opts){ opts = opts || {}; var s = { kind: kind, name: name, parentId: opts.parent }; return L.Layer(s); }

    var gTerrain = g('Terrain', 'terrain'), gTexture = g('Texture', 'texture'), gObjects = g('Objects', 'objects');
    //Next-wave chunk roots: locked, undeletable, fixed icon — same as the original three.
    var gSound = g('Sound', 'sound'), gWater = g('Water', 'water'),
        gPaths = g('Paths', 'paths'), gLighting = g('Lighting', 'lighting'),
        gNavmesh = g('Navmesh', 'navmesh'),
        //Ambience is its own chunk, not a corner of Sound: painted beds and placed emitters
        //are different verbs (paint a region vs drop a source), so they want different tools.
        gAmbience = g('Ambience', 'bed');
    var layers = [
      gTerrain,
        t('Sculpt',         { parent: gTerrain.id }),
        t('Base Heightmap', { parent: gTerrain.id, isBase: true }),
      gTexture,
        //Default stack auto-textures (procedural fill gated by a mask): rock on the steep
        //slopes, dirt on the low ground, grass everywhere else (the base floor).
        tx('Rock',   { parent: gTexture.id, texture: { materialId: 'rock', tiling: 8, fill: true, mask: { type: 'slope',  min: 30,  max: 90,  feather: 10 } } }),
        tx('Dirt',   { parent: gTexture.id, texture: { materialId: 'dirt', tiling: 8, fill: true, mask: { type: 'height', min: 0.0, max: 0.35, feather: 0.08 } } }),
        tx('Grass',  { parent: gTexture.id, isBase: true, texture: { materialId: 'grass', tiling: 8 } }),
      gObjects,
        ob('Scatter', { parent: gObjects.id }),
      gSound,
        pc('sound', 'Emitters', { parent: gSound.id }),
      gAmbience,
        //Seeded with maskId 0 so a fresh world can be painted immediately — an unpainted bed
        //ships nothing, so an unused default costs no bytes.
        L.Layer({ kind: 'bed', name: 'Ambient Bed', parentId: gAmbience.id, bed: { params: { maskId: 0 } } }),
      gWater,
        pc('water', 'Bodies', { parent: gWater.id }),
      gPaths,
        pc('paths', 'Routes', { parent: gPaths.id }),
      gLighting,
        pc('lighting', 'Lights', { parent: gLighting.id }),
      gNavmesh,
        pc('navmesh', 'Walkable', { parent: gNavmesh.id })
    ];
    return new L.LayerStack(layers);
  };
})();
