//Stamp (Clone) — POINTWISE tool that copies terrain from one place to another,
//like a clone-stamp. You Shift-click to set a SOURCE point, then drag to lay down
//a copy of the terrain AROUND that point — its relief, bumps and detail, not just
//its average height.
//
//Model (non-aligned): the source is the fixed neighbourhood around the Shift-
//clicked point S. Each dab maps the brush footprint 1:1 onto S's neighbourhood —
//the pixel under the brush CENTRE takes S's height, pixels toward the rim take
//S±offset — so every dab stamps a copy of S's surroundings wherever you paint.
//Shift-click again to move S; switching tools clears it.
//
//Source data comes from a FROZEN, full-resolution snapshot the editor builds once
//per drag (BrushEngine.buildCloneSource) and hands in on the stroke:
//  stroke.cloneSource    = { x, z }          the anchor point S
//  stroke.sourceSnapshot = { sample(wx,wz) } bilinear normalized height around S
//Reading that frozen copy (instead of the live heightfield) means Clone copies
//real relief and can't smear its own in-progress edits.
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
      var ss = stroke.sourceSnapshot, src = stroke.cloneSource;
      //No source set / snapshot built yet → nothing to clone. (The bridge also
      //blocks the stroke, but guard so a stray call can't disturb the terrain.)
      if(!ss || !src) return ctx.current;

      //Map this pixel's offset-from-brush-centre onto the source neighbourhood.
      var srcX = src.x + (ctx.worldX - stroke.worldX);
      var srcZ = src.z + (ctx.worldZ - stroke.worldZ);
      var srcH = ss.sample(srcX, srcZ);            //frozen, bilinear, normalized

      //Blend the target toward the cloned height by brush weight, so overlapping
      //dabs feather at the rim and repeated passes converge onto the source.
      var w = ctx.strength * ctx.falloff;
      return ctx.current + (srcH - ctx.current) * w;
    }
  });
})();
