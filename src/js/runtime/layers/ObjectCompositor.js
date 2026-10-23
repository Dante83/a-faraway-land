//ObjectCompositor — folds an objects layer's op log into a concrete instance list and
//drives the ObjectInstancer to render it. The objects analogue of TerrainCompositor /
//TextureCompositor: the op log is the authoring truth; this replays it deterministically.
//
//  place op → payload.instances:[{id, assetId, x, z, scale, rotationY, alignNormal}]  (added by id)
//  erase op → payload.removedIds:[...]                                                 (removed by id)
//  xform op → payload:{ids, dx, dz, dy, dAngle, dScale, pivotX, pivotZ, dTiltX, dTiltZ, keepFacing}
//             (non-destructive transform of placed instances about a pivot — clone + apply, so it
//             stacks/undoes cleanly; dTiltX/dTiltZ are the X/Z rotation axes, keepFacing = orbit
//             without self-spin for multi-select)
//  path  op → payload:{pathId, points, curve, seed, params, palette, instances:[...]}  (a re-editable
//             vector run; its baked instances are added by id, and the prior instances of the SAME
//             pathId are replaced — so editing = a new path op with the same id. The vector def is
//             surfaced on layer.objects.paths for the handle overlay / Selection editor.)
//
//Explicit-baked-instances model: every placement is a concrete record; erase deletes records.
//Object ops are never folded into baked tiles (objects have no tile store), so EVERY op
//replays regardless of the `baked` flag. The fold caches its result on layer.objects.instances
//so the right-panel minimap dot-plot reads the live set.
//
//Classic ES5. Pure data + a thin recompute() seam to the renderer.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.ObjectCompositor = {
    //Replay one objects layer's op log → its instance list (also cached on layer.objects).
    fold: function(layer){
      var out = [], idx = {}, paths = {}, pathIds = {}, i, j;
      if(!layer || !layer.opLog) return out;
      //Add an instance by id (later definition of the same id wins). Returns the out-index.
      function _add(inst){
        if(!inst || inst.id == null) return -1;
        if(idx[inst.id] == null){ idx[inst.id] = out.length; out.push(inst); }
        else out[idx[inst.id]] = inst;
        return idx[inst.id];
      }
      //AN OP LOG HAS TWO SHAPES and this has to take either. Live, it is an OpLog object with
      //`.ops`; serialized (layers.json, LayerStack.toJSON, anything that has been through
      //serializeLayer) it is a BARE ARRAY of ops. The `!layer.opLog` guard above passes for
      //both, so reading `.ops` unconditionally threw "can't access property length, ops is
      //undefined" the first time a caller handed this a serialized layer — a compile-time
      //export, where there is no live stack in sight and the serialized form looks like the
      //obvious thing to use.
      var ops = layer.opLog.ops || (Array.isArray(layer.opLog) ? layer.opLog : null);
      if(!ops) return out;
      for(i = 0; i < ops.length; i++){
        var op = ops[i];
        if(op.kind === 'place'){
          var arr = (op.payload && op.payload.instances) || [];
          for(j = 0; j < arr.length; j++) _add(arr[j]);
        } else if(op.kind === 'path'){
          //A path replaces its own prior run, then re-adds the new instances + records its vector.
          //payload.removed tombstones the whole path (a route delete files one of these — the
          //op-log stays append-only, and undoing the delete brings the path straight back).
          var p = op.payload || {}, pid = p.pathId;
          if(pid != null){
            //payload.detach ends the path's OWNERSHIP, not its pieces: each instance stays exactly
            //as it stands now (transforms included) but loses its pathId, so it is an ordinary
            //loose object from here on, individually selectable. The vector def goes.
            if(p.detach){
              if(pathIds[pid]){
                for(j = 0; j < pathIds[pid].length; j++){
                  var di = pathIds[pid][j], dinst = out[di]; if(!dinst) continue;
                  var loose = {}; for(var dk in dinst) if(dinst.hasOwnProperty(dk) && dk !== 'pathId') loose[dk] = dinst[dk];
                  out[di] = loose;
                }
              }
              pathIds[pid] = []; delete paths[pid]; continue;
            }
            if(pathIds[pid]){ for(j = 0; j < pathIds[pid].length; j++){ var oi = pathIds[pid][j]; if(out[oi]) out[oi] = null; } }
            if(p.removed){ pathIds[pid] = []; delete paths[pid]; continue; }
            var pinsts = p.instances || [], owned = [];
            for(j = 0; j < pinsts.length; j++){ var oidx = _add(pinsts[j]); if(oidx >= 0) owned.push(oidx); }
            pathIds[pid] = owned;
            paths[pid] = { pathId: pid, points: p.points || [], curve: p.curve || 'curve',
                           seed: p.seed || 0, params: p.params || {}, palette: p.palette || [],
                           spans: p.spans || null, joins: p.joins || null,
                           closed: !!p.closed };
          }
        } else if(op.kind === 'erase'){
          var ids = (op.payload && op.payload.removedIds) || [];
          for(j = 0; j < ids.length; j++){
            var rid = ids[j];
            if(idx[rid] != null) out[idx[rid]] = null;   //tombstone; compacted below
          }
        } else if(op.kind === 'xform'){
          //Non-destructive transform of already-placed instances. Carries a DELTA about a
          //pivot (so it stacks & pops cleanly); applied by CLONING the current instance —
          //never mutate the place op's stored object, or a re-fold would compound it.
          var xp = op.payload || {}, xids = xp.ids || [];
          for(j = 0; j < xids.length; j++){
            var xid = xids[j]; if(idx[xid] == null) continue;
            var cur = out[idx[xid]]; if(!cur) continue;
            out[idx[xid]] = L.ObjectCompositor.applyXform(cur, xp);
          }
        }
      }
      //An objects layer's run whose pieces have ALL been erased has nothing left to edit: drop its
      //vector so no ghost control points linger. (Only objects layers — a route with no kit
      //pieces is still a road, and its def must stay.)
      if(layer.kind === 'objects'){
        for(var rk in pathIds){
          if(!pathIds.hasOwnProperty(rk) || !pathIds[rk].length) continue;
          var alive = false;
          for(j = 0; j < pathIds[rk].length; j++) if(out[pathIds[rk][j]]){ alive = true; break; }
          if(!alive) delete paths[rk];
        }
      }
      var compact = [];
      for(i = 0; i < out.length; i++) if(out[i]) compact.push(out[i]);
      //Cache on the layer's placement payload: `objects` for object layers, the kind-named
      //payload (sound/water/paths/lighting — see Layer.normalizePlacement) otherwise, so
      //every placement chunk gets the same live instances + vector-paths cache for free.
      var payload = layer.objects ||
        (L.PLACEMENT_KINDS && L.PLACEMENT_KINDS.indexOf(layer.kind) >= 0 ? layer[layer.kind] : null);
      if(payload){ payload.instances = compact; payload.paths = paths; }
      return compact;
    },

    //Apply one xform DELTA (about a pivot) to an instance, returning a fresh clone — the
    //single source of truth shared by fold (committed ops) and the editor's live drag preview.
    //  xp = { dx, dz, dy, dAngle, dScale, dScaleX, dScaleY, dScaleZ, pivotX, pivotY, pivotZ,
    //         dTiltX, dTiltZ, dPitch, dRoll, keepFacing, scaleInPlace }
    //`dAngle` orbits the instance about the pivot (the group "turntable"). By default it ALSO
    //turns the instance's own facing (rotationY += dAngle) so a single object spins in place;
    //`keepFacing` (set for multi-select orbit) skips that, so objects swing around the hotspot
    //without self-rotating. `dTiltX`/`dTiltZ` are the X/Z rotation axes (off-vertical tilt). `dy`
    //moves the vertical reference: an Absolute-Y instance shifts its frozen world Y (yAbs),
    //otherwise its ground-relative lift (yOffset).
    applyXform: function(inst, xp){
      var ca = Math.cos(xp.dAngle || 0), sa = Math.sin(xp.dAngle || 0);
      //`rigid`: the group turns as ONE BODY (a wall). The orbit below spins positions the opposite
      //way round Y from rotationY (three.js turns +Y with x' = x cos + z sin, this has the sign
      //flipped), so with orbit AND self-turn the pieces swing out of line. Rigid flips the orbit
      //to the yaw's sense, so every piece keeps its place along the line AND its facing.
      if(xp.rigid) sa = -sa;
      var sc = (xp.dScale != null ? xp.dScale : 1), pvx = xp.pivotX || 0, pvz = xp.pivotZ || 0;
      //In-place scale grows each object about its OWN centre (position unchanged); group scale
      //(default off) spreads positions about the pivot. Rotation always orbits about the pivot.
      var posScale = xp.scaleInPlace ? 1 : sc;
      var nu = {}; for(var key in inst) if(inst.hasOwnProperty(key)) nu[key] = inst[key];
      var ox = inst.x - pvx, oz = inst.z - pvz;             //scale + rotate about pivot, then translate
      nu.x = pvx + posScale * (ca * ox - sa * oz) + (xp.dx || 0);
      nu.z = pvz + posScale * (sa * ox + ca * oz) + (xp.dz || 0);
      nu.rotationY = (inst.rotationY || 0) + (xp.keepFacing ? 0 : (xp.dAngle || 0));
      nu.tiltX = (inst.tiltX || 0) + (xp.dTiltX || 0);
      nu.tiltZ = (inst.tiltZ || 0) + (xp.dTiltZ || 0);
      //`dPitch`/`dRoll` are the LIGHT chunk's other two rotation axes (see core/lights): a light
      //has no Euler tilt — it has an aim (yaw = rotationY, pitch = aimPitch) and, for panels, a
      //roll about that aim. Only ever present when a light is the thing being transformed, so
      //objects/emitters pass straight through. aimPitch is clamped shy of ±90°, where the yaw
      //would become degenerate and aimDir would lose its heading.
      if(xp.dPitch){
        var MAX_PITCH = Math.PI / 2 - 0.01;
        var np = (inst.aimPitch || 0) + xp.dPitch;
        nu.aimPitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, np));
      }
      if(xp.dRoll) nu.roll = (inst.roll || 0) + xp.dRoll;
      nu.scale = (inst.scale != null ? inst.scale : 1) * sc;
      //PER-AXIS scale rides alongside the uniform scalar rather than replacing it: `scale` stays
      //the one number every existing reader (acoustic boxes, nav boxes, the bake, the scatter
      //jitter) already understands, and `scaleXYZ` is an optional [sx, sy, sz] MULTIPLIER on top,
      //absent by default. An instance without it behaves exactly as before, and an op log
      //recorded before per-axis existed replays byte-identically — which matters because this
      //whole system is event-sourced and replays on boot.
      if(xp.dScaleX != null || xp.dScaleY != null || xp.dScaleZ != null){
        var cur = inst.scaleXYZ || [1, 1, 1];
        var nx = cur[0] * (xp.dScaleX != null ? xp.dScaleX : 1);
        var ny = cur[1] * (xp.dScaleY != null ? xp.dScaleY : 1);
        var nz = cur[2] * (xp.dScaleZ != null ? xp.dScaleZ : 1);
        //Drop back to the absent form when a drag lands on uniform again, so an object that was
        //stretched and then un-stretched serializes identically to one that never was.
        var UNI = 1e-6;
        if(Math.abs(nx - 1) < UNI && Math.abs(ny - 1) < UNI && Math.abs(nz - 1) < UNI) delete nu.scaleXYZ;
        else nu.scaleXYZ = [nx, ny, nz];
      }
      if(inst.yMode === 'absolute') nu.yAbs = (inst.yAbs || 0) + (xp.dy || 0);
      else nu.yOffset = (inst.yOffset || 0) + (xp.dy || 0);
      //3D orbit: the X/Z rotation axes swing the instance's POSITION about the full 3D pivot
      //(pivotX, pivotY, pivotZ), not just tilt it in place. Only ABSOLUTE objects have a world Y
      //(yAbs) to orbit; relative ones are ground-glued, so they only tilt (no position swing).
      var dtx = xp.dTiltX || 0, dtz = xp.dTiltZ || 0;
      if((dtx || dtz) && inst.yMode === 'absolute'){
        var pvy = xp.pivotY || 0;
        var rx = nu.x - pvx, ry = (nu.yAbs || 0) - pvy, rz = nu.z - pvz;
        if(dtx){ var cx = Math.cos(dtx), sx = Math.sin(dtx), ny = cx * ry - sx * rz, nz = sx * ry + cx * rz; ry = ny; rz = nz; }   //about X (YZ plane)
        if(dtz){ var cz = Math.cos(dtz), sz2 = Math.sin(dtz), nx = cz * rx - sz2 * ry, ny2 = sz2 * rx + cz * ry; rx = nx; ry = ny2; }//about Z (XY plane)
        nu.x = pvx + rx; nu.z = pvz + rz; nu.yAbs = pvy + ry;
      }
      //Polyline instances (line sound emitters): the points ARE the instance, so they ride the
      //same pivot scale/rotate/translate as the anchor, and the anchor re-tracks their midpoint
      //(the convention every reader relies on for pick/export). Point y is the terrain height at
      //each node — vertical lift stays on yOffset (dy above), so y passes through untouched.
      if(inst.points && inst.points.length){
        var np = new Array(inst.points.length), mpx = 0, mpz = 0;
        for(var pi = 0; pi < inst.points.length; pi++){
          var pt = inst.points[pi];
          var pox = pt[0] - pvx, poz = pt[2] - pvz;
          var npx = pvx + posScale * (ca * pox - sa * poz) + (xp.dx || 0);
          var npz = pvz + posScale * (sa * pox + ca * poz) + (xp.dz || 0);
          np[pi] = [npx, pt[1], npz];
          mpx += npx; mpz += npz;
        }
        nu.points = np;
        nu.x = mpx / np.length; nu.z = mpz / np.length;
      }
      return nu;
    },

    //Recompute all visible objects layers and push the merged result to the instancer.
    //plan = [{layerId, instances}]; ctx.resolveAsset(id) → library asset.
    recompute: function(director, plan, ctx){
      if(!director) return;
      var inst = director._objectInstancer ||
        (director._objectInstancer = new ALand.runtime.ObjectInstancer(director));
      inst.sync(plan || [], (ctx && ctx.resolveAsset) ? ctx.resolveAsset : null);
    },

    //Re-drop existing instances onto the (sculpted) surface without rebuilding meshes.
    redrop: function(director){
      if(director && director._objectInstancer) director._objectInstancer.redrop();
    }
  };
})();
