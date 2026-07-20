//ObjectLibrary — the project's importable 3D object assets (browse + import side).
//
//This owns the list of object assets the user can browse and (later) place/scatter. It
//imports glTF/GLB files in-browser via THREE.GLTFLoader (attached to the THREE global by
//A-Frame), records each asset's bounds, and renders a small offscreen thumbnail so the
//Asset Browser can show a real preview. Actual scatter/placement rendering is NOT here —
//that's ObjectScatter's job, deferred to a later pass.
//
//Classic ES5 module style (matches ObjectScatter.js): a constructor on ALand.runtime,
//no framework deps beyond THREE. Thumbnails use a tiny dedicated WebGLRenderer so they
//never disturb the main terrain renderer / render loop.

ALand.runtime = ALand.runtime || {};

ALand.runtime.ObjectLibrary = function(){
  this.assets = [];          //[{ id, name, kind:'Imported', url, file, size:{x,y,z}, thumbnail }]
  this.onAssetsChanged = null;
  this._seq = 0;
  this._thumb = null;        //lazily-created { renderer, scene, camera, key, hemi, dir }
};

ALand.runtime.ObjectLibrary.prototype._changed = function(){
  if(this.onAssetsChanged) this.onAssetsChanged();
};

ALand.runtime.ObjectLibrary.prototype.getAssets = function(){ return this.assets; };

//What an asset is made of, as far as LIGHT is concerned: 'solid' (masonry — stops a ray),
//'foliage' (a medium — a ray passes through it, dimmed), or 'none' (invisible to light).
//The default reads `wind`, which foliage already sets: if it sways, it's leaves.
//
//ONE definition, because two consumers must agree or a tree lies about itself: the light
//BAKE traces foliage as a medium (LightBake._collect), and the real-time SHADOW MAP has to
//punch the same holes in the same canopy (ObjectInstancer's cutout). Split these and the
//baked forest floor is dappled while the live one sits under a solid black slab.
ALand.runtime.ObjectLibrary.occlusionOf = function(cfg){
  var c = cfg || {};
  if(c.occlusion === 'foliage' || c.occlusion === 'none' || c.occlusion === 'solid') return c.occlusion;
  return c.wind ? 'foliage' : 'solid';
};

//What the NAVMESH bake lets an avatar stand on — the same one-definition rule as
//occlusionOf. 'none' = obstacle only; 'top' = the bounding box's flat top (platforms,
//flat roofs); 'collider' = the uploaded collision hull's upward faces (pitched roofs).
//'collider' without an actual collision mesh degrades to 'top' at gather time.
ALand.runtime.ObjectLibrary.walkableOf = function(cfg){
  var c = cfg || {};
  if(c.walkable === 'top' || c.walkable === 'collider') return c.walkable;
  return 'none';
};

//Merge one-time import config (collider/pivot/upAxis/useLOD) onto an asset.
ALand.runtime.ObjectLibrary.prototype.setConfig = function(id, patch){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){
      var c = this.assets[i].config || (this.assets[i].config = {});
      for(var k in patch){ if(patch.hasOwnProperty(k)) c[k] = patch[k]; }
      this._changed();
      return;
    }
  }
};

//Parse a separate collision-mesh file (glb/gltf) and stash its parsed scene on the asset as
//`_colliderScene` (non-serialized, like `scene`) plus a tri count + filename in `config`.
//The inspector overlays `_colliderScene` as a wireframe to confirm fit; the physics pipeline
//(a-water hulls, convex/mesh colliders) consumes it later. cb(true|false) on done.
ALand.runtime.ObjectLibrary.prototype.loadColliderMesh = function(id, file, cb){
  var self = this, asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  if(!asset || !file || !window.THREE || !THREE.GLTFLoader || !/\.(glb|gltf)$/i.test(file.name)){ if(cb) cb(false); return; }
  var reader = new FileReader();
  reader.onload = function(){
    try {
      new THREE.GLTFLoader().parse(reader.result, '', function(gltf){
        var sc = gltf.scene || (gltf.scenes && gltf.scenes[0]) || null;
        asset._colliderScene = sc;
        var tris = 0;
        if(sc) sc.traverse(function(o){
          if(o.isMesh && o.geometry){ var g = o.geometry, pos = g.attributes && g.attributes.position;
            if(pos) tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
        });
        var c = asset.config || (asset.config = {});
        c.collider = 'mesh'; c.colliderMesh = file.name; c.colliderTris = Math.round(tris);
        self._changed();
        if(cb) cb(true);
      }, function(){ if(cb) cb(false); });
    } catch(e){ if(cb) cb(false); }
  };
  reader.onerror = function(){ if(cb) cb(false); };
  reader.readAsArrayBuffer(file);
};

//Parse a mesh file (glb/gltf) just to count its triangles — used to auto-rank uploaded
//custom LODs (most tris = LOD1). Doesn't mutate any asset or keep the scene. cb(tris|null).
ALand.runtime.ObjectLibrary.prototype.countMeshTris = function(file, cb){
  if(!file || !window.THREE || !THREE.GLTFLoader || !/\.(glb|gltf)$/i.test(file.name)){ if(cb) cb(null); return; }
  var reader = new FileReader();
  reader.onload = function(){
    try {
      new THREE.GLTFLoader().parse(reader.result, '', function(gltf){
        var sc = gltf.scene || (gltf.scenes && gltf.scenes[0]) || null, tris = 0;
        if(sc) sc.traverse(function(o){
          if(o.isMesh && o.geometry){ var g = o.geometry, pos = g.attributes && g.attributes.position;
            if(pos) tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
        });
        if(cb) cb(Math.round(tris));
      }, function(){ if(cb) cb(null); });
    } catch(e){ if(cb) cb(null); }
  };
  reader.onerror = function(){ if(cb) cb(null); };
  reader.readAsArrayBuffer(file);
};

//Remove an asset from the library (revokes its blob URL). Split children carry no URL/file.
//Fires onAssetsChanged. Returns true if something was removed.
ALand.runtime.ObjectLibrary.prototype.removeAsset = function(id){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){
      if(this.assets[i].url) URL.revokeObjectURL(this.assets[i].url);
      this.assets.splice(i, 1);
      this._changed();
      return true;
    }
  }
  return false;
};

//Assign an asset to a folder (or null to unfile). Fires onAssetsChanged.
ALand.runtime.ObjectLibrary.prototype.setFolder = function(id, folderId){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){ this.assets[i].folder = folderId || null; this._changed(); return; }
  }
};

//--- glTF splitting --------------------------------------------------------------------
//Many game assets pack multiple props (e.g. a row of trees) into one glTF. These helpers
//detect how the file decomposes and split it into separate library assets. Splitting is
//non-destructive: the original combined asset stays; children are appended.

//Collect every mesh in the asset with its world-space AABB. Returns [{ mesh, box, topId }]
//where topId identifies the top-level scene subtree the mesh lives in (used by node-split).
//
//Traverses the WHOLE scene (not just scene.children) so it's robust to any topology a
//glTF exporter produces — meshes on the scene root itself, a single wrapping "RootNode",
//meshes that also have children, deep nesting, etc. topId is derived by walking up to the
//mesh's top-level ancestor (the node whose parent is the scene root).
ALand.runtime.ObjectLibrary.prototype._meshItems = function(asset){
  var items = [];
  if(!asset || !asset.scene) return items;
  var root = asset.scene;
  root.updateMatrixWorld(true);
  //Index the top-level subtrees so node-split can group by them.
  var topIndex = {}; for(var k = 0; k < root.children.length; k++) topIndex[root.children[k].uuid] = k;
  var topOf = function(o){
    var cur = o;
    while(cur && cur.parent && cur.parent !== root) cur = cur.parent;
    return (cur && topIndex.hasOwnProperty(cur.uuid)) ? topIndex[cur.uuid] : 0;
  };
  root.traverse(function(o){
    if(o.isMesh && o.geometry){
      var box = new THREE.Box3().setFromObject(o);
      if(!box.isEmpty()) items.push({ mesh: o, box: box, topId: topOf(o) });
    }
  });
  return items;
};

//Estimate the number of distinct cluster positions along one axis from a list of values,
//by counting "large" gaps in the sorted sequence. Used to suggest grid rows/cols.
function _alClusterCount(vals){
  if(vals.length <= 1) return vals.length;
  vals = vals.slice().sort(function(a, b){ return a - b; });
  var span = vals[vals.length - 1] - vals[0];
  if(span <= 1e-6) return 1;
  var thresh = span * 0.18;     //a gap this wide marks a row/column break
  var n = 1;
  for(var i = 1; i < vals.length; i++){ if(vals[i] - vals[i - 1] > thresh) n++; }
  return n;
}

//Group items into a uniform rows×cols grid over their combined XZ bounds; returns an array
//of member-arrays for the occupied cells only.
function _alGridGroups(items, rows, cols){
  rows = Math.max(1, rows | 0); cols = Math.max(1, cols | 0);
  var min = { x: Infinity, z: Infinity }, max = { x: -Infinity, z: -Infinity };
  var centers = items.map(function(it){
    var c = new THREE.Vector3(); it.box.getCenter(c);
    min.x = Math.min(min.x, c.x); max.x = Math.max(max.x, c.x);
    min.z = Math.min(min.z, c.z); max.z = Math.max(max.z, c.z);
    return c;
  });
  var sx = (max.x - min.x) || 1, sz = (max.z - min.z) || 1;
  var cells = {};
  for(var i = 0; i < items.length; i++){
    var c = centers[i];
    var ci = Math.min(cols - 1, Math.max(0, Math.floor(((c.x - min.x) / sx) * cols)));
    var ri = Math.min(rows - 1, Math.max(0, Math.floor(((c.z - min.z) / sz) * rows)));
    var key = ri + '_' + ci;
    (cells[key] = cells[key] || []).push(items[i]);
  }
  return Object.keys(cells).map(function(k){ return cells[k]; });
}

//Group items by spatial proximity: union-find over items whose world AABBs intersect (or
//sit within a small gap of each other). This is the "objects that never intersect" idea —
//a tree's trunk + canopy + roots overlap, so they cluster into ONE object, while separate
//trees in a row stay apart. Returns an array of member-arrays, one per cluster.
//
//The merge tolerance is a small fraction of the MEDIAN mesh size (robust to one oversized
//part skewing a max-based epsilon) — big enough to bridge tiny authoring gaps inside one
//object, small enough not to swallow a neighbour.
function _alConnectedGroups(items){
  var n = items.length, parent = [];
  for(var i = 0; i < n; i++) parent[i] = i;
  function find(a){ while(parent[a] !== a){ parent[a] = parent[parent[a]]; a = parent[a]; } return a; }
  function uni(a, b){ var ra = find(a), rb = find(b); if(ra !== rb) parent[ra] = rb; }

  var dims = items.map(function(it){ var s = new THREE.Vector3(); it.box.getSize(s); return Math.max(s.x, s.y, s.z); });
  var sorted = dims.slice().sort(function(a, b){ return a - b; });
  var median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  var eps = median * 0.12;   //half-gap tolerance: parts closer than ~0.24·median merge

  var grown = items.map(function(it){ var b = it.box.clone(); if(eps > 0) b.expandByScalar(eps); return b; });
  for(var a = 0; a < n; a++) for(var b2 = a + 1; b2 < n; b2++){ if(grown[a].intersectsBox(grown[b2])) uni(a, b2); }
  var comps = {};
  for(var m = 0; m < n; m++){ var r = find(m); (comps[r] = comps[r] || []).push(items[m]); }
  return Object.keys(comps).map(function(key){ return comps[key]; });
}

//Report how an asset would decompose under each mode (for the split UI).
ALand.runtime.ObjectLibrary.prototype.analyzeSplit = function(id){
  var asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  var out = { meshes: 0, node: { count: 0 }, grid: { rows: 1, cols: 1, cells: 0 }, connected: { count: 0 }, suggested: 'grid', skinned: false, failed: false };
  if(!asset || !asset.scene){ out.failed = !!(asset && asset._failed); return out; }
  out.skinned = !!asset.skinned;
  var items = this._meshItems(asset);
  out.meshes = items.length;
  if(!items.length){ out.failed = !!asset._failed; return out; }

  //node: distinct top-level subtrees that contain meshes.
  var tops = {}; items.forEach(function(it){ tops[it.topId] = 1; });
  out.node.count = Object.keys(tops).length;

  //grid: suggest rows (Z) × cols (X) from the center distribution.
  var cx = [], cz = [];
  items.forEach(function(it){ var c = new THREE.Vector3(); it.box.getCenter(c); cx.push(c.x); cz.push(c.z); });
  var cols = _alClusterCount(cx), rows = _alClusterCount(cz);
  if(rows * cols < 2){ var s = Math.ceil(Math.sqrt(items.length)); rows = s; cols = s; }
  out.grid.rows = rows; out.grid.cols = cols;
  out.grid.cells = _alGridGroups(items, rows, cols).length;

  //connected components (proximity clusters).
  out.connected.count = _alConnectedGroups(items).length;

  //Prefer proximity grouping — it keeps each multi-mesh object (trunk+canopy) whole, which
  //is what node/grid splitting tends to break. Fall back to grid, then node.
  out.suggested = out.connected.count > 1 ? 'connected'
                : (out.grid.cells > 1 ? 'grid' : 'node');
  return out;
};

//Split `id` into separate library assets per `spec = { mode, rows, cols }`. Non-destructive.
//Returns the number of child assets created (0 if nothing to split / skinned).
ALand.runtime.ObjectLibrary.prototype.splitAsset = function(id, spec){
  spec = spec || {};
  var asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  if(!asset || !asset.scene) return 0;
  if(asset.skinned){ console.warn('[a-land] ObjectLibrary: refusing to split a skinned/rigged asset (' + asset.name + ')'); return 0; }

  var items = this._meshItems(asset);
  if(!items.length) return 0;

  var groups;
  if(spec.mode === 'node'){
    var byTop = {};
    items.forEach(function(it){ (byTop[it.topId] = byTop[it.topId] || []).push(it); });
    groups = Object.keys(byTop).map(function(k){ return byTop[k]; });
  } else if(spec.mode === 'connected'){
    groups = _alConnectedGroups(items);
  } else {
    groups = _alGridGroups(items, spec.rows || 1, spec.cols || 1);
  }
  if(groups.length < 2) return 0;   //nothing meaningful to split

  var self = this, made = 0;
  groups.forEach(function(members, gi){
    //Build a self-contained scene from world-baked clones of the member meshes.
    var grp = new THREE.Group();
    members.forEach(function(it){
      var m = it.mesh;
      m.updateWorldMatrix(true, false);
      var clone = m.clone();
      clone.position.set(0, 0, 0); clone.quaternion.identity(); clone.scale.set(1, 1, 1);
      clone.applyMatrix4(m.matrixWorld);   //bake world transform into the clone's local
      grp.add(clone);
    });
    var box = new THREE.Box3().setFromObject(grp);
    var size = new THREE.Vector3(); box.getSize(size);

    //Recenter the child on its own origin: XZ to the part's center and its base to y=0, so a
    //split part places under the cursor (not at its old position in the combined file) and
    //rests on the ground. The members are direct children of grp with their world translation
    //baked into .position, so shifting each position recenters the whole part.
    var center = new THREE.Vector3(); box.getCenter(center);
    grp.children.forEach(function(ch){ ch.position.x -= center.x; ch.position.z -= center.z; ch.position.y -= box.min.y; });
    box = new THREE.Box3().setFromObject(grp);   //refresh so the thumbnail frames the recentered part

    var tris = 0, verts = 0, mats = {};
    grp.traverse(function(o){
      if(o.isMesh && o.geometry){
        var g = o.geometry, pos = g.attributes && g.attributes.position;
        if(pos){ verts += pos.count; tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
        var mm = o.material; if(mm){ (Array.isArray(mm) ? mm : [mm]).forEach(function(x){ if(x) mats[x.uuid] = 1; }); }
      }
    });

    var child = {
      id: 'obj-' + (++self._seq),
      name: asset.name + ' #' + (gi + 1),
      kind: 'Imported', parentId: asset.id,
      url: null, file: null,
      //THE SPLIT RECIPE. A split child has no source File — its geometry is carved out of
      //the parent's — so it cannot be written to disk the way an imported asset is, and it
      //used to be dropped from objects.json without a word. Recording how it was made lets
      //the save re-derive it on load from the parent (which DOES persist), for the cost of
      //four fields instead of a duplicate copy of the geometry. `index` is this child's
      //position in the group list, which is deterministic for a given parent + spec.
      _split: { mode: spec.mode || 'grid', rows: spec.rows || 1, cols: spec.cols || 1, index: gi },
      scene: grp,
      size: { x: size.x, y: size.y, z: size.z },
      tris: Math.round(tris), verts: verts, materials: Object.keys(mats).length,
      format: asset.format,
      animations: [], _clips: null, skinned: false, bones: 0,
      folder: asset.folder || null,
      //Inherit the parent's import config INCLUDING scale — a split child's geometry is in the
      //parent's unit space, so the parent's scale gives it the same world size it had in the whole.
      config: { collider: asset.config.collider, pivot: asset.config.pivot, upAxis: asset.config.upAxis, useLOD: asset.config.useLOD, wind: asset.config.wind,
                scale: asset.config.scale, refType: asset.config.refType, refSize: asset.config.refSize },
      lods: [{ name: 'LOD0', source: 'mesh', tris: Math.round(tris), screen: 100 }],
      thumbnail: null, _failed: false
    };
    try { child.thumbnail = self._renderThumbnail(child.scene, box); }
    catch(err){ console.warn('[a-land] ObjectLibrary: split thumbnail failed for ' + child.name, err); }
    self.assets.push(child);
    made++;
  });
  if(made) this._changed();
  return made;
};

//Import one or more picked files. Accepts .glb (binary, self-contained) and .gltf
//(JSON; embedded/base64 resources). Returns the count queued; fires onAssetsChanged as
//each asset's scene parses + thumbnail renders. External-resource .gltf (.bin/textures
//as separate files) is out of scope for this pass.
ALand.runtime.ObjectLibrary.prototype.importFiles = function(fileList){
  var self = this;
  var files = Array.prototype.slice.call(fileList || []);
  var queued = 0;
  if(!window.THREE || !THREE.GLTFLoader){
    console.warn('[a-land] ObjectLibrary: THREE.GLTFLoader unavailable; cannot import objects');
    return 0;
  }
  files.forEach(function(file){
    if(!/\.(glb|gltf)$/i.test(file.name)) return;
    queued++;
    var asset = {
      id: 'obj-' + (++self._seq),
      name: file.name.replace(/\.[^.]+$/, ''),
      kind: 'Imported',
      url: URL.createObjectURL(file),
      file: file,
      size: null,
      thumbnail: null,
      tris: null, verts: null, materials: null,
      format: /\.glb$/i.test(file.name) ? 'GLB' : 'glTF',
      //Rig/animation metadata (filled on parse). animations = lightweight descriptors for
      //the UI; _clips keeps the live THREE.AnimationClip objects for the preview's mixer.
      animations: [], _clips: null, skinned: false, bones: 0,
      folder: null,
      //One-time import config (the inspector edits these; defaults are sensible). `wind`
      //is foliage-wind intent captured now; the shader hook is a later, user-driven pass.
      config: { collider: 'box', pivot: 'center', upAxis: 'y', useLOD: true, wind: false },
      _failed: false
    };
    self.assets.push(asset);
    self._changed();

    var reader = new FileReader();
    reader.onload = function(){
      try {
        var loader = new THREE.GLTFLoader();
        loader.parse(reader.result, '', function(gltf){
          asset.scene = gltf.scene || (gltf.scenes && gltf.scenes[0]) || null;
          if(asset.scene){
            var box = new THREE.Box3().setFromObject(asset.scene);
            var size = new THREE.Vector3(); box.getSize(size);
            asset.size = { x: size.x, y: size.y, z: size.z };
            //Mesh stats for the browse preview / configure inspector.
            var tris = 0, verts = 0, mats = {}, bones = 0, skinned = false;
            asset.scene.traverse(function(o){
              if(o.isMesh && o.geometry){
                var g = o.geometry, pos = g.attributes && g.attributes.position;
                if(pos){ verts += pos.count; tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
                var m = o.material;
                if(m){ (Array.isArray(m) ? m : [m]).forEach(function(mm){ if(mm) mats[mm.uuid] = 1; }); }
              }
              if(o.isSkinnedMesh){
                skinned = true;
                if(o.skeleton && o.skeleton.bones) bones = Math.max(bones, o.skeleton.bones.length);
              }
            });
            asset.tris = Math.round(tris); asset.verts = verts;
            asset.materials = Object.keys(mats).length;
            asset.skinned = skinned; asset.bones = bones;
            //Animation clips: keep the live objects for the preview mixer + a light list for UI.
            asset._clips = (gltf.animations && gltf.animations.length) ? gltf.animations : null;
            asset.animations = (gltf.animations || []).map(function(c){
              return { name: c.name || 'clip', duration: c.duration || 0 };
            });
            if(gltf.asset && gltf.asset.version) asset.format = (asset.format === 'GLB' ? 'GLB' : 'glTF') + ' ' + gltf.asset.version;
            //glTF embeds its own LODs rarely; expose the base mesh as LOD0 and let the
            //inspector show auto-LOD placeholders (decimation itself is deferred).
            asset.lods = [{ name: 'LOD0', source: 'mesh', tris: asset.tris, screen: 100 }];
            try { asset.thumbnail = self._renderThumbnail(asset.scene, box); }
            catch(err){ console.warn('[a-land] ObjectLibrary: thumbnail failed for ' + asset.name, err); }
          }
          self._changed();
        }, function(err){
          asset._failed = true;
          console.warn('[a-land] ObjectLibrary: parse failed for ' + asset.name, err);
          self._changed();
        });
      } catch(err){
        asset._failed = true;
        console.warn('[a-land] ObjectLibrary: import error for ' + asset.name, err);
        self._changed();
      }
    };
    reader.onerror = function(){ asset._failed = true; self._changed(); };
    //GLTFLoader.parse handles both ArrayBuffer (.glb) and JSON-string (.gltf). Reading
    //as ArrayBuffer works for both: the loader sniffs the binary magic and falls back to
    //decoding the buffer as text for JSON glTF.
    reader.readAsArrayBuffer(file);
  });
  return queued;
};

//Re-import a previously-saved asset from raw glTF/GLB bytes, KEEPING its original id +
//import config (so placed instances that reference the id still resolve on project reload).
//Mirrors importFiles' parse path but takes an ArrayBuffer + a manifest entry instead of a
//File. Marks the asset persisted (it already lives on disk) so a re-save doesn't rewrite it.
//cb(true|false) when the parse completes.
ALand.runtime.ObjectLibrary.prototype.importBuffer = function(buffer, meta, cb){
  var self = this; meta = meta || {};
  if(!buffer || !window.THREE || !THREE.GLTFLoader){ if(cb) cb(false); return; }
  if(meta.id){ var n = parseInt(String(meta.id).replace(/^obj-/, ''), 10); if(n > self._seq) self._seq = n; }
  var asset = {
    id: meta.id || ('obj-' + (++self._seq)),
    name: meta.name || 'object',
    kind: 'Imported', url: null, file: null,
    size: meta.size || null, thumbnail: null,
    tris: null, verts: null, materials: null,
    format: meta.format || 'GLB',
    animations: [], _clips: null, skinned: false, bones: 0,
    folder: meta.folder || null,
    config: meta.config || { collider: 'box', pivot: 'center', upAxis: 'y', useLOD: true, wind: false },
    _failed: false, _persisted: true, _persistFile: meta.file || null
  };
  self.assets.push(asset);
  try {
    new THREE.GLTFLoader().parse(buffer, '', function(gltf){
      asset.scene = gltf.scene || (gltf.scenes && gltf.scenes[0]) || null;
      if(asset.scene){
        var box = new THREE.Box3().setFromObject(asset.scene);
        var size = new THREE.Vector3(); box.getSize(size);
        asset.size = { x: size.x, y: size.y, z: size.z };
        var tris = 0, verts = 0, mats = {}, bones = 0, skinned = false;
        asset.scene.traverse(function(o){
          if(o.isMesh && o.geometry){ var g = o.geometry, pos = g.attributes && g.attributes.position;
            if(pos){ verts += pos.count; tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
            var m = o.material; if(m){ (Array.isArray(m) ? m : [m]).forEach(function(mm){ if(mm) mats[mm.uuid] = 1; }); } }
          if(o.isSkinnedMesh){ skinned = true; if(o.skeleton && o.skeleton.bones) bones = Math.max(bones, o.skeleton.bones.length); }
        });
        asset.tris = Math.round(tris); asset.verts = verts; asset.materials = Object.keys(mats).length;
        asset.skinned = skinned; asset.bones = bones;
        asset._clips = (gltf.animations && gltf.animations.length) ? gltf.animations : null;
        asset.animations = (gltf.animations || []).map(function(c){ return { name: c.name || 'clip', duration: c.duration || 0 }; });
        asset.lods = [{ name: 'LOD0', source: 'mesh', tris: asset.tris, screen: 100 }];
        try { asset.thumbnail = self._renderThumbnail(asset.scene, box); }
        catch(err){ console.warn('[a-land] ObjectLibrary: reload thumbnail failed for ' + asset.name, err); }
      }
      self._changed();
      if(cb) cb(!!asset.scene);
    }, function(err){
      asset._failed = true; console.warn('[a-land] ObjectLibrary: reload parse failed for ' + asset.name, err);
      self._changed(); if(cb) cb(false);
    });
  } catch(err){ asset._failed = true; self._changed(); if(cb) cb(false); }
};

//Lazily build (once) a tiny offscreen renderer + scene used to snapshot thumbnails.
ALand.runtime.ObjectLibrary.prototype._ensureThumb = function(){
  if(this._thumb) return this._thumb;
  var SIZE = 128;
  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(SIZE, SIZE);
  renderer.setClearColor(0x000000, 0);
  if('outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1e6);
  var hemi = new THREE.HemisphereLight(0xffffff, 0x404048, 1.1);
  var dir = new THREE.DirectionalLight(0xffffff, 1.4);
  dir.position.set(1, 1.4, 0.8);
  scene.add(hemi); scene.add(dir);
  this._thumb = { renderer: renderer, scene: scene, camera: camera, size: SIZE };
  return this._thumb;
};

//Render one object centered + framed in the thumbnail renderer; return a PNG data-URL.
ALand.runtime.ObjectLibrary.prototype._renderThumbnail = function(objScene, box){
  var t = this._ensureThumb();
  var center = new THREE.Vector3(); box.getCenter(center);
  var size = new THREE.Vector3();  box.getSize(size);
  var maxDim = Math.max(size.x, size.y, size.z) || 1;

  //A throwaway holder so the asset's scene graph isn't reparented permanently.
  var holder = new THREE.Group();
  holder.add(objScene);
  holder.position.set(-center.x, -center.y, -center.z);   //recenter on origin
  t.scene.add(holder);

  var cam = t.camera;
  var dist = maxDim * 1.9;
  cam.position.set(dist * 0.75, dist * 0.7, dist * 0.95);
  cam.near = Math.max(maxDim * 0.01, 0.001);
  cam.far = dist * 10;
  cam.lookAt(0, 0, 0);
  cam.updateProjectionMatrix();

  t.renderer.render(t.scene, cam);
  var url = t.renderer.domElement.toDataURL('image/png');

  t.scene.remove(holder);
  holder.remove(objScene);   //hand the scene back to the asset, undamaged
  return url;
};

//Free GPU/blob resources (e.g. on project close). Safe to call once.
ALand.runtime.ObjectLibrary.prototype.dispose = function(){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].url) URL.revokeObjectURL(this.assets[i].url);
  }
  if(this._thumb && this._thumb.renderer) this._thumb.renderer.dispose();
  this._thumb = null;
};
