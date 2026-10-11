//Stamp (Clone) — POINTWISE tool that copies terrain from one place to another,
//like a clone-stamp. You Shift-click to set a SOURCE point, then drag to lay down
//a copy of the terrain AROUND that point — its relief, bumps and detail, not just
//its average height.
//
//Model (PSP-style, aligned per DRAG): the first dab of a drag fixes the offset
//O = S − firstDab, and every pixel the drag touches copies from (pixel + O). The source
//travels WITH the brush, so one drag clones outward across as large an area as you paint
//— not just the brush-sized patch around S, over and over. Releasing the button and
//starting a new drag re-anchors at S. Shift-click again to move S; switching tools clears it.
//
//LAYER-SCOPED: the source is the ACTIVE LAYER's own relief (its height over the base
//ground under it), not the composite of every layer — so cloning on one layer never
//copies another layer's hills. The copy is re-seated on the destination's base:
//  target(layer) = base(dst) + relief(dst + O)
//and the kernel blends the LAYER's value toward it. Live tiles hold the COMPOSITE, so the
//snapshot also reports what the other layers add at the destination (offset); during a
//per-layer replay the tiles hold only this layer and that offset is 0.
//
//Source data is FROZEN at the start of the drag (live: the compositor's cached layer
//tiles; replay: a copy of the replayed tiles before the op's dabs), so Clone can't smear
//its own in-progress edits, and replay reads exactly what the live drag read:
//  stroke.cloneOffset    = { x, z }
//  stroke.sourceSnapshot = BrushEngine.buildLayerCloneSource(...)
//An op filed WITHOUT cloneOffset (before 2026-10-11) carried no source and replays as nothing.
//
//KERNEL CONTRACT (see registry.js / BrushEngine.js):
//  value(ctx) — returns ABSOLUTE new normalized height [0,1]; engine clamps.
//  ctx = { current, worldX, worldZ, falloff, strength, sign, params, stroke }
//  NEVER touch tiles, textures, history, director, or other files.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'stamp',
    label: 'Clone',
    params: {},

    value: function(ctx){
      var stroke = ctx.stroke;
      var ss = stroke.sourceSnapshot, off = stroke.cloneOffset;
      //No source set → nothing to clone. (The bridge also blocks the stroke, but guard so
      //a stray call can't disturb the terrain.)
      if(!ss || !off) return ctx.current;
      var rel = ss.relief(ctx.worldX + off.x, ctx.worldZ + off.z);
      if(rel === null) return ctx.current;         //off the world / not streamed: transparent
      var layerCur = ctx.current - ss.offset(ctx.worldX, ctx.worldZ);
      var target = ss.base(ctx.worldX, ctx.worldZ) + rel;
      //Blend the layer toward the cloned height by brush weight, so overlapping dabs
      //feather at the rim and repeated passes converge onto the source.
      var w = ctx.strength * ctx.falloff;
      return ctx.current + (target - layerCur) * w;
    }
  });
})();
