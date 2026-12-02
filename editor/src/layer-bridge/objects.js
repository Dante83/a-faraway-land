//layer-bridge/objects.js — Object selection + transform, editable vector paths, route defs.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //Used by other layer-bridge parts, which reach them as LBP.<name> (see layer-bridge/core.js).
  LBP._targetPathsLayerId = _targetPathsLayerId;

  //--- object selection + transform -------------------------------------------
  //Ids of the target objects layer's instances whose centre falls inside a SELECTION
  //descriptor (marquee/lasso) — the object analogue of _objectIdsInRegion, using the
  //shared SelectionMask weight. Pieces of a Line/Path run count too (selecting some is fine).
  B._objectIdsInSelection = function(desc){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer || !desc) return [];
    var SM = ALand.runtime.tools.SelectionMask;
    var insts = L.ObjectCompositor.fold(layer), ids = [];
    for(var i = 0; i < insts.length; i++){
      if(SM.weightAt(desc, insts[i].x, insts[i].z) > 0.001) ids.push(insts[i].id);
    }
    return B._expandLinks(ids);   //touching any part of a linked object takes all of it
  };

  //--- LINKED (compound) objects ---------------------------------------------------------
  //Objects → Selection ▸ Link bundles several placed objects into ONE: every member carries the
  //same `linkId`, so a click on any part selects the whole, and it moves / turns / scales / is
  //duplicated / deleted as one rigid body. It is only a shared tag on otherwise ordinary
  //instances (the way `pathId` ties a Line/Path run together), filed as a 'place' edit of the
  //members, so Link and Unlink are each ONE undo step and survive save/reload with no new op
  //kind. Line/Path run pieces can't join: their run re-places them whenever its path is
  //edited, which would silently drop the tag (Detach them from the run first).
  //Ids of every member of the link group `id` belongs to (target layer), or null if unlinked.
  B._linkGroupIds = function(id){
    var lid = LBP._targetObjectLayerId(), layer = lid ? B.layers._stack.find(lid) : null;
    if(!layer || id == null) return null;
    var insts = L.ObjectCompositor.fold(layer), k = null, out = [], i;
    for(i = 0; i < insts.length; i++) if(insts[i].id === id){ k = insts[i].linkId; break; }
    if(k == null) return null;
    for(i = 0; i < insts.length; i++) if(insts[i].linkId === k) out.push(insts[i].id);
    return out;
  };
  //`ids` grown to whole link groups (order kept, no duplicates).
  B._expandLinks = function(ids){
    var lid = LBP._targetObjectLayerId(), layer = lid ? B.layers._stack.find(lid) : null;
    if(!layer || !ids || !ids.length) return ids || [];
    var insts = L.ObjectCompositor.fold(layer), want = {}, keys = {}, seen = {}, out = [], i;
    for(i = 0; i < ids.length; i++) want[ids[i]] = 1;
    for(i = 0; i < insts.length; i++) if(want[insts[i].id] && insts[i].linkId != null) keys[insts[i].linkId] = 1;
    for(i = 0; i < ids.length; i++) if(!seen[ids[i]]){ seen[ids[i]] = 1; out.push(ids[i]); }
    for(i = 0; i < insts.length; i++){
      var it = insts[i];
      if(it.linkId != null && keys[it.linkId] && !seen[it.id]){ seen[it.id] = 1; out.push(it.id); }
    }
    return out;
  };
  //How the selection stands for the Link tool: {canLink, canUnlink, linkable, runPieces, groups}.
  B._linkState = function(ids){
    var insts = B.objectInstancesByIds(ids || []), groups = {}, nG = 0, linkable = 0, runs = 0, loose = 0;
    for(var i = 0; i < insts.length; i++){
      if(insts[i].pathId){ runs++; continue; }
      linkable++;
      if(insts[i].linkId != null){ if(!groups[insts[i].linkId]){ groups[insts[i].linkId] = 1; nG++; } }
      else loose++;
    }
    //Link needs two or more things to bundle: loose objects and/or existing linked objects
    //(linking two linked objects MERGES them). A single linked object can only be unlinked.
    return { canLink: (loose + nG) >= 2, canUnlink: nG > 0, linkable: linkable, runPieces: runs, groups: nG };
  };
  //Link the selection into one object (merging any linked objects in it). → new linkId|null.
  B._linkObjects = function(ids){
    var st = B._linkState(ids);
    if(!st.canLink) return null;
    var all = B._expandLinks(ids), members = [], insts = B.objectInstancesByIds(all);
    for(var i = 0; i < insts.length; i++) if(!insts[i].pathId) members.push(insts[i].id);
    var linkId = 'link-' + Date.now().toString(36) + '-' + ((Math.random() * 1e6) | 0);
    B._patchObjects(members, function(c){ c.linkId = linkId; });
    //…and it goes straight into the library (Objects ▸ Single's picker, the Object Library's
    //"Linked objects"), because that is where people look for the thing they just made — an
    //extra Save button in the Link panel was easy to miss (Dante: "nothing under the model
    //picker … that suggests we've added a new item"). Save to Library in the panel renames it
    //or refreshes it after the parts are moved.
    B._saveLinkedSet(members, null, linkId);
    return linkId;
  };
  //Break every linked object in the selection back into its separate objects. They stay exactly
  //where they are (and keep every move/turn/scale they had). → number of objects freed.
  B._unlinkObjects = function(ids){
    var all = B._expandLinks(ids), insts = B.objectInstancesByIds(all), members = [];
    //A saved linked object stamped by a Line/Path run is linked by the RUN (its re-bake would put
    //the tag straight back): Detach from run first, and then it unlinks like any other.
    for(var i = 0; i < insts.length; i++) if(insts[i].linkId != null && !insts[i].pathId) members.push(insts[i].id);
    if(!members.length) return 0;
    B._patchObjects(members, function(c){ delete c.linkId; });
    return members.length;
  };
  //PUBLIC names for the UI (editor/ui may only use the bridge's public surface — see
  //tests/test-project-file/check-ui-boundary.js). Same functions; the _private names stay for
  //the other bridge parts that already call them.
  B.linkState = function(ids){ return B._linkState(ids); };
  B.linkObjects = function(ids){ return B._linkObjects(ids); };
  B.unlinkObjects = function(ids){ return B._unlinkObjects(ids); };
  B.allLinked = function(ids){ return B._allLinked(ids); };
  B.rigidSelection = function(ids){ return B._rigidSelection(ids); };
  B.allRunPieces = function(ids){ return B._allRunPieces(ids); };
  B.detachRuns = function(ids){ return B._detachRuns(ids); };
  B.saveLinkedSet = function(ids, name){ return B._saveLinkedSet(ids, name); };
  //{id: world Y} for the given instances right now (Absolute → yAbs; else ground + lift). A rigid
  //tilt records these in its op so the fold can swing ground-relative parts too.
  B.objectWorldYs = function(ids){
    var insts = B.objectInstancesByIds(ids || []), out = {};
    for(var i = 0; i < insts.length; i++){
      var it = insts[i];
      out[it.id] = (it.yMode === 'absolute' && it.yAbs != null) ? it.yAbs
        : ((B.director && B.director.getHeightAt) ? B.director.getHeightAt(it.x, it.z) : 0) + (it.yOffset || 0);
    }
    return out;
  };

  //--- saved linked objects (library STAMPS) ----------------------------------------------
  //Instance fields that belong to WHERE a placement is, not WHAT it is — never saved in a part.
  var _PLACE_ONLY = { id: 1, x: 1, z: 1, linkId: 1, pathId: 1, yAbs: 1 };
  //Save the linked object(s) in `ids` to the library as ONE entry. Parts are recorded relative
  //to the selection's centre (mean x/z); an Absolute-Y part keeps its height over the ground at
  //that centre. Run pieces are skipped (they can't be linked). → the new entry's id|null.
  //`srcLinkId` (optional) names the linked object this entry is made from; it defaults to the
  //parts' own linkId. An entry already made from that linked object is UPDATED in place (parts,
  //lights, and the name when one is given) rather than duplicated, so Link → Save to Library
  //never leaves two entries for one thing.
  B._saveLinkedSet = function(ids, name, srcLinkId){
    if(!B.linkedSets) return null;
    var insts = B.objectInstancesByIds(B._expandLinks(ids || [])).filter(function(i){ return !i.pathId; });
    if(!insts.length) return null;
    //A single LOOSE object (a lantern with its light hung on it) is keyed by its own id, so
    //saving it again updates its entry too.
    if(srcLinkId == null) srcLinkId = insts[0].linkId != null ? insts[0].linkId
      : (insts.length === 1 ? 'inst:' + insts[0].id : null);
    var cx = 0, cz = 0, i, k;
    for(i = 0; i < insts.length; i++){ cx += insts[i].x; cz += insts[i].z; }
    cx /= insts.length; cz /= insts.length;
    var gy = B.director && B.director.getHeightAt ? B.director.getHeightAt(cx, cz) : 0;
    var parts = insts.map(function(it){
      var p = {};
      for(k in it) if(it.hasOwnProperty(k) && !_PLACE_ONLY[k]) p[k] = it[k];
      p.dx = it.x - cx; p.dz = it.z - cz;
      if(it.yMode === 'absolute') p.dyAbs = (it.yAbs || 0) - gy;
      return p;
    });
    //Lights hung on the parts come along: each remembers WHICH part it hangs on, where it is
    //relative to the centre (dx/dz, height h over the centre's ground) and which way it faces.
    var partOf = {}; insts.forEach(function(it, ix){ partOf[it.id] = ix; });
    var lights = [];
    (B._lightsAttachedTo ? B._lightsAttachedTo(insts.map(function(it){ return it.id; })) : []).forEach(function(pr){
      var li = pr.inst, wp = B._lightWorldPos ? B._lightWorldPos(li) : null;
      if(!wp || partOf[li.attach.instanceId] == null) return;
      var rec = {};
      for(k in li) if(li.hasOwnProperty(k) && !{ id: 1, x: 1, z: 1, attach: 1, yAbs: 1, yOffset: 1, yMode: 1 }[k]) rec[k] = li[k];
      rec.rotationY = (li.rotationY || 0) + (wp.dYaw || 0);
      lights.push({ part: partOf[li.attach.instanceId], dx: wp.x - cx, dz: wp.z - cz, h: wp.y - gy, light: rec });
    });
    var prev = srcLinkId != null ? B.linkedSets.forLink(srcLinkId) : null;
    var id = prev ? B.linkedSets.update(prev.id, parts, name) : B.linkedSets.add(name, parts, srcLinkId);
    var saved = B.linkedSets.getSet(id);
    if(saved){ if(lights.length) saved.lights = lights; else delete saved.lights; }
    return id;
  };
  //The library entry made from the linked object `ids` belongs to, or null (public: the Link
  //panel says whether the selection is already in the library).
  B.linkedSetFor = function(ids){
    if(!B.linkedSets) return null;
    var insts = B.objectInstancesByIds(B._expandLinks(ids || []));
    for(var i = 0; i < insts.length; i++) if(insts[i].linkId != null && !insts[i].pathId) return B.linkedSets.forLink(insts[i].linkId);
    if(insts.length === 1 && !insts[0].pathId) return B.linkedSets.forLink('inst:' + insts[0].id);
    return null;
  };
  //What Save to Library can do with this selection, or null: ONE linked object, or ONE loose
  //object that has lights attached (a lantern and its flame — Link needs two objects, so that
  //pair could never reach the library and had to be copy/pasted around). → {kind, lights}.
  B.librarySaveState = function(ids){
    var insts = B.objectInstancesByIds(B._expandLinks(ids || [])).filter(function(i){ return !i.pathId; });
    if(!insts.length) return null;
    var st = B._linkState(ids);
    var nLights = B._lightsAttachedTo ? B._lightsAttachedTo(insts.map(function(i){ return i.id; })).length : 0;
    if(st.groups === 1 && !st.canLink) return { kind: 'linked', lights: nLights };
    if(insts.length === 1 && insts[0].linkId == null && nLights > 0) return { kind: 'withLights', lights: nLights };
    return null;
  };
  //Place a saved linked object with Single: its parts as ONE new linked object on the target
  //objects layer, and its lights hung on the matching new parts (target lighting layer), all in
  //one undo step. → number of parts placed.
  B._placeLinkedSet = function(setId, x, z, yaw, scale, tilt){
    var set = B.linkedSets && B.linkedSets.getSet(setId);
    if(!set) return 0;
    var parts = B._stampParts(set.parts, x, z, yaw, scale, null, tilt);
    if(!parts.length) return 0;
    B._placeObjects(parts, 'place');
    var lights = B._stampSetLights(set, parts, x, z, yaw, scale, tilt, LBP._targetObjectLayerId());
    if(lights.length && B._placeLightsOn) B._placeLightsOn(null, lights, 'place', B._lastObjectOp ? B._lastObjectOp.action : null);
    return parts.length;
  };
  //The light records a stamp of `set` hangs on `parts` (from _stampParts, same call's args). The
  //light's spot follows the same yaw/scale/tilt as the parts; it is attached to the stamped part
  //it was saved on (skipped if that part's asset has left the library).
  B._stampSetLights = function(set, parts, x, z, yaw, scale, tilt, objLayerId){
    var C = L.ObjectCompositor, LT = ALand.core.lights, out = [];
    if(!set.lights || !set.lights.length || !LT) return out;
    var gh = function(px, pz){ return (B.director && B.director.getHeightAt) ? B.director.getHeightAt(px, pz) : 0; };
    var s = (scale > 0) ? scale : 1, c = Math.cos(yaw || 0), sn = Math.sin(yaw || 0), gc = gh(x, z);
    var E = (tilt && (tilt[0] || tilt[1])) ? C.mat3Mul(C.mat3Rx(tilt[0] || 0), C.mat3Rz(tilt[1] || 0)) : null;
    var byPart = {}, pidx = parts._partIdx || [];
    for(var i = 0; i < parts.length; i++) byPart[pidx[i]] = parts[i];
    set.lights.forEach(function(sl){
      var host = byPart[sl.part];
      if(!host) return;
      var v = [sl.dx * s, sl.h * s, sl.dz * s];
      if(E) v = C.mat3Vec(E, v[0], v[1], v[2]);
      var X = x + v[0] * c + v[2] * sn, Z = z - v[0] * sn + v[2] * c, Y = gc + v[1];
      var li = {}; for(var k in sl.light) if(sl.light.hasOwnProperty(k)) li[k] = sl.light[k];
      li.id = 'light-' + (B._lightSeq = (B._lightSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
      li.x = X; li.z = Z; li.yMode = 'relative'; li.yOffset = Y - gh(X, Z);
      li.rotationY = (sl.light.rotationY || 0) + (yaw || 0);
      var hy = (host.yMode === 'absolute' && host.yAbs != null) ? host.yAbs : gh(host.x, host.z) + (host.yOffset || 0);
      li.attach = LT.attachRecord(objLayerId, host.id, { x: host.x, y: hy, z: host.z, rotY: host.rotationY || 0 }, li, Y);
      out.push(li);
    });
    return out;
  };
  //The instances a saved linked object stamps at (x, z), turned by `yaw` (radians, three.js sense —
  //the same rigid turn the Rotate gizmo gives a linked object) and grown by `scale` about its
  //centre. Fresh ids and ONE fresh linkId, so every stamp is its own linked object. Parts whose
  //asset is no longer in the library are left out. → [] when the entry is gone or empty.
  B._stampLinkedSet = function(setId, x, z, yaw, scale){
    var set = B.linkedSets && B.linkedSets.getSet(setId);
    if(!set || !set.parts || !set.parts.length) return [];
    return B._stampParts(set.parts, x, z, yaw, scale, null);
  };
  //The stamp itself, from a PARTS LIST (a saved entry's, or the copy a Line/Path run keeps in its
  //palette snapshot so a re-bake never depends on the library). `o` (optional, for runs):
  //{ idFor(k) → the k-th part's id, linkId, pathId } — stable ids so a re-bake keeps any moves.
  //Without it every part gets a fresh random id and the stamp a fresh linkId.
  //`tilt` ([tiltX, tiltZ], radians, in the stamp's own frame — the same meaning a single object's
  //tilt has) tips the WHOLE stamp as one rigid body about its BASE: the parts' centre at ground
  //level. With one part this is exactly a plain instance with that tilt; with several, each part
  //swings with the body and its own orientation is composed (ObjectCompositor.rigidRotate).
  B._stampParts = function(parts, x, z, yaw, scale, o, tilt){
    var tilted = !!(tilt && (tilt[0] || tilt[1]));
    var out0 = B._stampPartsFlat(parts, x, z, yaw, scale, o);
    if(!tilted || !out0.length) return out0;
    var C = L.ObjectCompositor, gh = function(px, pz){ return (B.director && B.director.getHeightAt) ? B.director.getHeightAt(px, pz) : 0; };
    var gc = gh(x, z), s = (scale > 0) ? scale : 1;
    //World turn T = Ry(yaw)·Rx·Rz·Ry(−yaw): the tilt, in the stamp's frame.
    var T = C.mat3Mul(C.mat3Mul(C.mat3Ry(yaw || 0), C.mat3Mul(C.mat3Rx(tilt[0] || 0), C.mat3Rz(tilt[1] || 0))), C.mat3Ry(-(yaw || 0)));
    for(var i = 0; i < out0.length; i++){
      var nu = out0[i];
      //The part's height in the stamp, measured from the base (as if the ground were flat at
      //the stamp's centre): its lift, or its saved height for an Absolute part.
      var h = nu.yMode === 'absolute' ? (nu.yAbs - gc) : (nu.yOffset || 0);
      var wy = gc + h;
      //Rigid swing about the base; then a ground-relative part re-expresses its new world
      //height against the ground actually under it.
      C.rigidRotate(nu, T, wy, { x: x, y: gc, z: z });
      if(nu.yMode !== 'absolute'){
        var newWorld = wy + ((nu.yOffset || 0) - h);
        nu.yOffset = newWorld - gh(nu.x, nu.z);
      }
    }
    return out0;
  };
  B._stampPartsFlat = function(parts, x, z, yaw, scale, o){
    if(!parts || !parts.length) return [];
    var s = (scale > 0) ? scale : 1, c = Math.cos(yaw || 0), sn = Math.sin(yaw || 0);
    var linkId = (o && o.linkId) || ('link-' + Date.now().toString(36) + '-' + ((Math.random() * 1e6) | 0));
    var gy = null, out = [];
    out._partIdx = [];   //which saved part each stamped instance came from (lights hang by it)
    for(var i = 0; i < parts.length; i++){
      var p = parts[i];
      if(B.objects && B.objects.getAsset && !B.objects.getAsset(p.assetId)) continue;
      out._partIdx.push(i);
      var inst = {};
      for(var k in p) if(p.hasOwnProperty(k) && k !== 'dx' && k !== 'dz' && k !== 'dyAbs') inst[k] = p[k];
      inst.id = (o && o.idFor) ? o.idFor(i) : 'inst-' + (B._instSeq = (B._instSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
      if(o && o.pathId) inst.pathId = o.pathId;
      inst.x = x + s * (p.dx * c + p.dz * sn);
      inst.z = z + s * (-p.dx * sn + p.dz * c);
      inst.rotationY = (p.rotationY || 0) + (yaw || 0);
      inst.scale = (p.scale != null ? p.scale : 1) * s;
      if(p.yOffset) inst.yOffset = p.yOffset * s;
      if(p.yMode === 'absolute'){
        if(gy == null) gy = B.director && B.director.getHeightAt ? B.director.getHeightAt(x, z) : 0;
        inst.yAbs = gy + (p.dyAbs || 0) * s;
      }
      //A ONE-part entry (a lantern saved with its light) places a plain object: a linked object
      //of one is just an Unlink button that does nothing. Runs still tag every stamp.
      if(parts.length > 1 || (o && o.linkId)) inst.linkId = linkId;
      out.push(inst);
    }
    return out;
  };
  //A parts list's horizontal footprint in its own frame (before any yaw): the box around every
  //part, each taken as a circle of half its widest side (so a part's own turn can't poke out).
  //→ {minX, maxX, minZ, maxZ}. Line/Path's End to end lays a saved linked object by this.
  B._partsFootprint = function(parts, scale){
    var s = (scale > 0) ? scale : 1, f = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for(var i = 0; i < (parts || []).length; i++){
      var p = parts[i], a = B.objects && B.objects.getAsset ? B.objects.getAsset(p.assetId) : null;
      if(!a) continue;
      var r = a.size ? Math.max(a.size.x || 0, a.size.z || 0) * 0.5 * ((a.config && a.config.scale) || 1) * (p.scale != null ? p.scale : 1) : 0.5;
      f.minX = Math.min(f.minX, p.dx - r); f.maxX = Math.max(f.maxX, p.dx + r);
      f.minZ = Math.min(f.minZ, p.dz - r); f.maxZ = Math.max(f.maxZ, p.dz + r);
    }
    if(!(f.maxX >= f.minX)) return { minX: -0.5 * s, maxX: 0.5 * s, minZ: -0.5 * s, maxZ: 0.5 * s };
    return { minX: f.minX * s, maxX: f.maxX * s, minZ: f.minZ * s, maxZ: f.maxZ * s };
  };

  //True when the selection should turn as ONE BODY: every piece is in a Line/Path run or a
  //linked object (see gizmo _gzApplyRot — the rigid orbit + self-turn).
  B._rigidSelection = function(ids){
    var insts = B.objectInstancesByIds(ids);
    if(!insts.length || insts.length < ids.length) return false;
    for(var i = 0; i < insts.length; i++) if(!insts[i].pathId && insts[i].linkId == null) return false;
    return true;
  };
  //True when every selected piece is part of a linked object: scaling must then spread their
  //positions about the pivot (Group), or the parts would each grow in place and overlap/part.
  B._allLinked = function(ids){
    var insts = B.objectInstancesByIds(ids);
    if(!insts.length) return false;
    for(var i = 0; i < insts.length; i++) if(insts[i].linkId == null) return false;
    return true;
  };

  //Nearest instance (run pieces included) to a world point within maxDist metres: the
  //click-pick's fallback when the ray misses every mesh. id|null.
  B._objectIdAt = function(wx, wz, maxDist){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer) return null;
    var insts = L.ObjectCompositor.fold(layer), best = null, md = (maxDist || 4), bestD = md * md;
    for(var i = 0; i < insts.length; i++){
      var dx = insts[i].x - wx, dz = insts[i].z - wz, d = dx * dx + dz * dz;
      if(d < bestD){ bestD = d; best = insts[i].id; }
    }
    return best;
  };

  //Nearest instance to a world point across ALL objects layers → {layerId, id}|null. The
  //light attach pick uses this (the anchor object may live on any layer, not just the target).
  B._objectItemAt = function(wx, wz, maxDist){
    var ls = B.layers._stack.layers, best = null, md = (maxDist || 4), bestD = md * md;
    for(var li = 0; li < ls.length; li++){
      if(ls[li].kind !== 'objects') continue;
      var insts = L.ObjectCompositor.fold(ls[li]);
      for(var i = 0; i < insts.length; i++){
        if(insts[i].pathId) continue;
        var dx = insts[i].x - wx, dz = insts[i].z - wz, d = dx * dx + dz * dz;
        if(d < bestD){ bestD = d; best = { layerId: ls[li].id, id: insts[i].id }; }
      }
    }
    return best;
  };

  B._targetObjectLayer = function(){ return LBP._targetObjectLayerId(); };

  //The objects layer an instance id lives on (any visible-or-not objects layer), or null.
  //Selection and transforms only ever act on the TARGET layer, so a click that lands on an
  //object from another layer has to make that layer the active one first (see SEL.objects.pick).
  B._objectLayerOf = function(id){
    var ls = B.layers._stack.layers;
    for(var li = 0; li < ls.length; li++){
      if(ls[li].kind !== 'objects') continue;
      var insts = L.ObjectCompositor.fold(ls[li]);
      for(var i = 0; i < insts.length; i++) if(insts[i].id === id) return ls[li].id;
    }
    return null;
  };

  //Every id in the Line/Path run that instance `id` belongs to (target objects layer), or null
  //when it is a loose object. Clicking one wall piece selects the whole wall through this.
  B._pathRunIds = function(id){
    var lid = LBP._targetObjectLayerId(), layer = lid ? B.layers._stack.find(lid) : null;
    if(!layer || id == null) return null;
    var insts = L.ObjectCompositor.fold(layer), pid = null, out = [], i;
    for(i = 0; i < insts.length; i++) if(insts[i].id === id){ pid = insts[i].pathId; break; }
    if(pid == null) return null;
    for(i = 0; i < insts.length; i++) if(insts[i].pathId === pid) out.push(insts[i].id);
    return out;
  };

  //True when EVERY id is a piece of a Line/Path run (the rotate gizmo turns such a selection rigidly).
  B._allRunPieces = function(ids){
    var insts = B.objectInstancesByIds(ids);
    if(!insts.length || insts.length < ids.length) return false;
    for(var i = 0; i < insts.length; i++) if(!insts[i].pathId) return false;
    return true;
  };

  //Detach: end the path ownership of every run the given ids belong to. The pieces stay put
  //(and keep any move/rotate/scale they have had) but become loose objects you can pick one at
  //a time. One 'path' op per run, so each is one undo step. Returns the number of runs freed.
  B._detachRuns = function(ids){
    var layerId = LBP._targetObjectLayerId();
    if(layerId == null || !ids || !ids.length) return 0;
    var layer = B.layers._stack.find(layerId), insts = L.ObjectCompositor.fold(layer), set = {}, runs = {}, n = 0, i;
    for(i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(i = 0; i < insts.length; i++) if(set[insts[i].id] && insts[i].pathId) runs[insts[i].pathId] = 1;
    LBP._flushObjectShaping();
    for(var pid in runs){
      if(!runs.hasOwnProperty(pid)) continue;
      B.layers.recordStroke(layerId, L.Operation({ layerId: layerId, kind: 'path', toolId: 'detach', payload: { pathId: pid, detach: true } }));
      n++;
    }
    if(n){
      L.ObjectCompositor.fold(layer);
      if(B.layers._bump) B.layers._bump();
      LBP._scheduleObjectRecompute();
      if(B.onChange) B.onChange();
    }
    return n;
  };

  //Folded instance objects for a set of ids (from the target objects layer), in id order.
  B.objectInstancesByIds = function(ids){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer || !ids || !ids.length) return [];
    var insts = L.ObjectCompositor.fold(layer), set = {}, out = [];
    for(var i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(var j = 0; j < insts.length; j++) if(set[insts[j].id]) out.push(insts[j]);
    return out;
  };

  //File a non-destructive transform of the selected instances as ONE 'xform' op (delta about
  //pivot). Undo/redo/save/reload come for free via the op log + ObjectCompositor fold.
  B.fileObjectTransform = function(payload){
    var layerId = LBP._targetObjectLayerId();
    if(layerId == null || !payload || !payload.ids || !payload.ids.length) return false;
    LBP._flushObjectShaping();       //the previous action's mound, filed under the previous action
    var op = L.Operation({ layerId: layerId, kind: 'xform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleObjectRecompute();
    LBP._scheduleObjectShaping(layerId, op.action);   //a moved house takes its pad with it
    if(B.onChange) B.onChange();
    return true;
  };

  //Live preview of an in-progress transform (not recorded): rebuild the object plan but
  //replace the target layer's selected instances with their provisional transform, then sync
  //the instancer immediately. `_endObjectTransformPreview` just re-runs the committed recompute
  //(re-folds from the op log), so it doubles as the "revert preview" on cancel.
  B.previewObjectTransform = function(ids, payload){
    if(!B.director || !B.director._ready) return;
    var targetId = LBP._targetObjectLayerId();
    var plan = LBP._buildObjectPlan(), set = {};
    for(var i = 0; i < (ids || []).length; i++) set[ids[i]] = 1;
    for(var p = 0; p < plan.length; p++){
      if(plan[p].layerId !== targetId) continue;
      var src = plan[p].instances, out = new Array(src.length);
      for(var j = 0; j < src.length; j++){
        out[j] = set[src[j].id] ? L.ObjectCompositor.applyXform(src[j], payload) : src[j];
      }
      plan[p] = { layerId: plan[p].layerId, instances: out };
    }
    L.ObjectCompositor.recompute(B.director, plan, LBP._objectReplayCtx());
  };
  B._endObjectTransformPreview = function(){ LBP._runObjectRecompute(); };

  //Duplicate: file a 'place' op of CLONES (fresh ids) of the given instances, offset by
  //(dx,dz). The originals stay put; returns the new ids so the caller can select the copies.
  B._duplicateObjects = function(ids, dx, dz){
    var src = B.objectInstancesByIds(ids);
    if(!src.length) return [];
    var hung = B._snapshotAttachedLights(ids);
    var out = B._placeCopies(src, B._runDefsFor(src), dx, dz, 'duplicate');
    if(hung.length) B._cloneAttachedLights(hung, B._lastCopyMap || {}, dx, dz, LBP._targetObjectLayerId(),
                                           B._lastObjectOp ? B._lastObjectOp.action : null);
    return out;
  };

  //Snapshot the vector def of every Line/Path run that `insts` contains IN FULL (all of its
  //pieces). A run you copy whole stays a run; a handful of its pieces is just loose objects.
  //→ { pathId: {points, curve, seed, params, palette} }
  B._runDefsFor = function(insts){
    var lid = LBP._targetObjectLayerId(), layer = lid ? B.layers._stack.find(lid) : null, out = {};
    if(!layer || !insts || !insts.length) return out;
    var all = L.ObjectCompositor.fold(layer), total = {}, have = {}, defs = B._objectPaths(), i;
    for(i = 0; i < all.length; i++) if(all[i].pathId) total[all[i].pathId] = (total[all[i].pathId] || 0) + 1;
    for(i = 0; i < insts.length; i++) if(insts[i].pathId) have[insts[i].pathId] = (have[insts[i].pathId] || 0) + 1;
    for(var pid in have){
      if(!have.hasOwnProperty(pid) || have[pid] !== total[pid] || !defs[pid]) continue;
      var d = defs[pid];
      out[pid] = { points: (d.points || []).map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }),
                   curve: d.curve, seed: d.seed, params: d.params, palette: d.palette };
    }
    return out;
  };

  //File copies of instance records, offset by (dx,dz), as NEW things with fresh ids. A run
  //whose def is in `paths` (see _runDefsFor) is filed again as a RUN — a new pathId, its own
  //control points moved with it, every piece keeping the transform it has now — so a pasted
  //wall is still one wall. Everything else lands as loose objects. Returns the new ids.
  B._placeCopies = function(copies, paths, dx, dz, toolId){
    var runs = {}, loose = [], ids = [], i, k, relink = {};
    //A copied linked object is a NEW linked object: its parts share a fresh linkId, never the
    //original's (or picking the copy would select the original too).
    function rec(src){
      var c = {}; for(k in src) if(src.hasOwnProperty(k)) c[k] = src[k]; c.x += (dx || 0); c.z += (dz || 0);
      if(c.linkId != null){
        c.linkId = relink[c.linkId] || (relink[c.linkId] = 'link-' + Date.now().toString(36) + '-' + ((Math.random() * 1e6) | 0));
      }
      return c;
    }
    for(i = 0; i < copies.length; i++){
      var pid = copies[i].pathId;
      if(pid && paths && paths[pid]) (runs[pid] = runs[pid] || []).push(copies[i]); else loose.push(copies[i]);
    }
    var idMap = {};   //source id → copy id (attached lights re-hang on the copies by this)
    for(var rp in runs){
      if(!runs.hasOwnProperty(rp)) continue;
      var d = paths[rp], npid = 'path-' + (B._pathSeq = (B._pathSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0), insts = [];
      for(i = 0; i < runs[rp].length; i++){
        var c = rec(runs[rp][i]); c.id = npid + ':' + i; c.pathId = npid;
        idMap[runs[rp][i].id] = c.id;
        insts.push(c); ids.push(c.id);
      }
      B._placePath({ pathId: npid, curve: d.curve, seed: d.seed, params: d.params, palette: d.palette, instances: insts,
        points: d.points.map(function(p){ return { x: p.x + (dx || 0), y: p.y || 0, z: p.z + (dz || 0), sink: p.sink }; }) }, toolId);
    }
    if(loose.length){
      var made = [];
      for(i = 0; i < loose.length; i++){
        var l = rec(loose[i]); delete l.pathId;
        l.id = 'inst-' + (B._instSeq = (B._instSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
        idMap[loose[i].id] = l.id;
        made.push(l); ids.push(l.id);
      }
      B._placeObjects(made, toolId);
    }
    B._lastCopyMap = idMap;
    return ids;
  };

  //--- lights ATTACHED to objects travel with them ----------------------------------------
  //A light hung on an object with Light ▸ Attach is part of that object: copying, duplicating,
  //deleting or saving the object takes its lights along (and copying the light takes the object).
  //Every light on any lighting layer whose attach names one of `ids` on objects layer
  //`objLayerId` (default: the target one). → [{layerId, inst}]
  B._lightsAttachedTo = function(ids, objLayerId){
    var olid = objLayerId != null ? objLayerId : LBP._targetObjectLayerId(), set = {}, out = [], i;
    for(i = 0; i < (ids || []).length; i++) set[ids[i]] = 1;
    var ls = B.layers._stack.layers;
    for(var li = 0; li < ls.length; li++){
      if(ls[li].kind !== 'lighting') continue;
      var insts = L.ObjectCompositor.fold(ls[li]);
      for(i = 0; i < insts.length; i++){
        var a = insts[i].attach;
        if(a && set[a.instanceId] && (a.layerId == null || a.layerId === olid)) out.push({ layerId: ls[li].id, inst: insts[i] });
      }
    }
    return out;
  };
  //Snapshot attached lights for a later copy: re-based onto their parent's CURRENT pose (world
  //coordinates, see _rebaseLight), so a copy needs no parent to resolve — not even after a Cut.
  B._snapshotAttachedLights = function(ids, objLayerId){
    return B._lightsAttachedTo(ids, objLayerId).map(function(p){
      return { layerId: p.layerId, inst: B._rebaseLight ? B._rebaseLight(p.inst) : p.inst };
    });
  };
  //File copies of snapshotted lights hung on the COPIES of their parents: `idMap` (source object
  //id → copy id, from _placeCopies), offset (dx, dz), attached to objects layer `objLayerId`,
  //and joined to the object op's undo group. Lights whose parent wasn't copied are skipped.
  //→ [{layerId, id}] of the new lights.
  B._cloneAttachedLights = function(snaps, idMap, dx, dz, objLayerId, group){
    var by = {}, order = [], made = [];
    for(var i = 0; i < (snaps || []).length; i++){
      var s = snaps[i], a = s.inst.attach, nid = a && idMap[a.instanceId];
      if(!nid) continue;
      var c = {}; for(var k in s.inst) if(s.inst.hasOwnProperty(k)) c[k] = s.inst[k];
      c.id = 'light-' + (B._lightSeq = (B._lightSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
      c.x = (c.x || 0) + (dx || 0); c.z = (c.z || 0) + (dz || 0);
      c.attach = {}; for(k in a) if(a.hasOwnProperty(k)) c.attach[k] = a[k];
      c.attach.layerId = objLayerId; c.attach.instanceId = nid;
      if(c.attach.px != null){ c.attach.px += (dx || 0); c.attach.pz += (dz || 0); }
      var key = String(s.layerId);
      if(!by[key]){ by[key] = { layerId: s.layerId, insts: [] }; order.push(by[key]); }
      by[key].insts.push(c);
    }
    for(i = 0; i < order.length; i++){
      var lid = B._placeLightsOn ? B._placeLightsOn(order[i].layerId, order[i].insts, 'paste', group) : null;
      if(lid != null) for(var j = 0; j < order[i].insts.length; j++) made.push({ layerId: lid, id: order[i].insts[j].id });
    }
    return made;
  };


  //Re-place the given instances with per-instance property edits applied — for changes that
  //aren't a uniform affine DELTA (switching Y mode or tilt space, where each instance needs its
  //own captured value). Files a 'place' op of the patched clones (SAME ids → fold replaces them),
  //so the edit is one undo step and survives reload. `patch(clone, gy)` mutates the clone; gy =
  //the ground height under it (for freezing an absolute world Y).
  B._patchObjects = function(ids, patch){
    var src = B.objectInstancesByIds(ids);
    if(!src.length || !B.director) return false;
    var out = [];
    for(var i = 0; i < src.length; i++){
      var c = {}; for(var k in src[i]) if(src[i].hasOwnProperty(k)) c[k] = src[i][k];
      patch(c, B.director.getHeightAt(c.x, c.z));
      out.push(c);
    }
    return B._placeObjects(out, 'edit');
  };

  //#3 Y mode. RELATIVE = ground-relative lift (yOffset); ABSOLUTE = frozen world Y (yAbs) that
  //ignores the terrain. Switching freezes/restores the current world height so nothing jumps.
  B.setObjectsYMode = function(ids, mode){
    return B._patchObjects(ids, function(c, gy){
      if(mode === 'absolute'){
        if(c.yMode !== 'absolute') c.yAbs = gy + (c.yOffset || 0);   //freeze current world Y
        c.yMode = 'absolute';
      } else {
        c.yMode = 'relative';        //Relative = glued to the ground: no manual height, so
        c.yOffset = 0;               //re-seat flush onto the surface (lift lives in Absolute)
        delete c.yAbs;
      }
    });
  };

  //#6 tilt space for the X/Z rotation axes: OBJECT = tilt in the object's local frame (post-yaw),
  //WORLD = tilt in world axes (pre-yaw). Carried per-instance so it renders consistently.
  B.setObjectsTiltSpace = function(ids, space){
    return B._patchObjects(ids, function(c){ c.tiltSpace = (space === 'world') ? 'world' : 'object'; });
  };

  //Animation clip for the given instances. `anim` = {clip, speed, sync}; {clip: null} = this one
  //stands still (drawn instanced again); null = no override, play whatever the ASSET plays
  //(config.anim, else its first clip — see ObjectInstancer _animOf). One undo step, like the other
  //per-instance patches. A clip name the asset doesn't have is harmless: it draws static.
  B.setObjectsAnimation = function(ids, anim){
    return B._patchObjects(ids, function(c){
      if(!anim){ delete c.anim; return; }
      if(!anim.clip){ c.anim = { clip: null }; return; }
      c.anim = { clip: String(anim.clip),
                 speed: (anim.speed != null && isFinite(+anim.speed)) ? +anim.speed : 1,
                 sync: !!anim.sync };
    });
  };

  //The active objects layer's scatter palette ([{assetId, weight, scaleMin, scaleMax}], maybe
  //empty). bridge.js scatter/place read this to draw weighted assets, falling back to the
  //single picked asset when empty.
  B._activeObjectPalette = function(){
    var id = LBP._targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
    return (l && l.objects && l.objects.palette) || [];
  };

  //--- editable vector paths -------------------------------------------------
  //File a `path` op carrying the editable vector def + its baked instances (see bridge _commitPath/
  //_buildPathInstances). Folds like a place op but is replaceable by pathId (editing files a new one).
  B._placePath = function(def, toolId){
    var layerId = LBP._targetObjectLayerId();
    if(layerId == null || !def || !def.pathId) return false;
    var op = L.Operation({ layerId: layerId, kind: 'path', toolId: toolId || 'path', payload: def });
    B.layers.recordStroke(layerId, op);
    B._lastObjectOp = op;
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleObjectRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //The active objects layer's stored vector paths ({pathId: {points,curve,seed,params,palette}}),
  //for the bridge overlay and (later) the Selection editor.
  B._objectPaths = function(){
    var id = LBP._targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
    return (l && l.objects && l.objects.paths) || {};
  };

  //Re-edit a stored path's control points → re-bake deterministically (stored seed/params/palette)
  //and file a new `path` op (same pathId, supersedes). The seam the Selection toolset's drag-handles
  //call; console-callable now: ALandEditor._editPath(pathId, [{x,z},...]). Returns true if re-filed.
  B._editPath = function(pathId, newPoints){
    var paths = B._objectPaths(), def = paths[pathId];
    if(!def || !newPoints || newPoints.length < 2) return false;
    var next = { pathId: pathId, curve: def.curve, seed: def.seed, params: def.params, palette: def.palette,
                 points: newPoints.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }) };
    if(!B._rebakePath) return false;                       //bridge supplies the deterministic baker
    next.instances = B._rebakePath(next);
    return B._placePath(next, 'path-edit');
  };

  //--- routes (the Paths chunk) ------------------------------------------------
  //A ROUTE is the Paths chunk's editable vector: the same re-editable `path` op the objects
  //chunk uses (ObjectCompositor supersedes by pathId), filed on a paths-kind layer — but a
  //route also SHAPES the world under itself:
  //  • terrain — PathSolve's grade-limited roadbed, rasterized as a region delta and filed
  //    as a 'bake' op (payload.routeId) on the auto-managed "Route carves" terrain layer.
  //    Re-editing supersedes by routeId (see _buildFoldPlan); path op + carve op share one
  //    cross-layer op GROUP, so a single undo reverts both together.
  //  • texture — a fromRoutes texture layer per material paints the ribbon (generated
  //    coverage; see TextureCompositor._routesCoverage). No ops — it re-derives from the
  //    live route defs, so undo/redo of the route op moves the ribbon automatically.
  //  • meshes — kit instances baked into the path op (absolute-Y, seated on the roadbed
  //    PROFILE so they stay flush with the carved ground), rendered by ObjectInstancer
  //    because _buildObjectPlan folds paths layers too.

  //The paths layer a route files under (mirrors _targetObjectLayerId).
  function _targetPathsLayerId(){
    var id = LBP._targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'paths') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'paths') return ls[i].id;
    return null;
  }
  B._targetPathsLayerId = _targetPathsLayerId;

  //Every visible paths layer's route defs: [{ layerId, def }] (defs from the fold cache,
  //which ObjectCompositor keeps on layer.paths.paths).
  B._allRouteDefs = function(){
    var stack = B.layers._stack, out = [];
    for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'paths' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      ALand.runtime.layers.ObjectCompositor.fold(l);
      var defs = (l.paths && l.paths.paths) || {};
      for(var k in defs){ if(defs.hasOwnProperty(k)) out.push({ layerId: l.id, def: defs[k] }); }
    }
    return out;
  };
  //EVERY route def in the world ({pathId: def}), from every paths layer, hidden ones included —
  //for anything that starts from a road it already has the id of: a filed carve, a junction arm,
  //a dirty route. The carves all live in ONE terrain layer whichever paths layer drew the road,
  //and hiding a paths layer does not retire them, so asking only the ACTIVE layer (routeDefs
  //below) reported every carve of every other layer as "gone" — sunken-shores, three paths
  //layers: 20 false alarms per compile — and left those roads out of Re-carve, carve sharing,
  //the stale-road gate and the junction depth.
  B.allRouteDefsById = function(){
    var stack = B.layers._stack, out = {};
    for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'paths') continue;
      ALand.runtime.layers.ObjectCompositor.fold(l);
      var defs = (l.paths && l.paths.paths) || {};
      for(var k in defs) if(defs.hasOwnProperty(k)) out[k] = defs[k];
    }
    return out;
  };
  //The active paths layer's route defs ({pathId: def}), for the overlay + node editing.
  B.routeDefs = function(){
    var id = _targetPathsLayerId(), l = id ? B.layers._stack.find(id) : null;
    if(!l) return {};
    ALand.runtime.layers.ObjectCompositor.fold(l);
    return (l.paths && l.paths.paths) || {};
  };
})();
