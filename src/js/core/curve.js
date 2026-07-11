//core/curve — THREE-free polyline utilities for the sound authoring side.
//
//Line emitters store their CONTROL points ([[x,y,z], …] + curve:'line'|'curve'); everything
//that needs the smooth shape (EmitterGizmos rendering, SoundscapeExport) densifies through
//here. Deliberately not THREE.CatmullRomCurve3 (the objects-path densifier): SoundscapeExport
//runs under plain Node in tests/test-sound, so this must stay dependency-free. Centripetal
//parameterisation (alpha 0.5) — no loops or cusps when control spacing is uneven.
//
//Classic ES5, ALand.core namespace (loaded like acoustics.js: <script> in the editor,
//new Function(source)(ALand) in the Node tests).

ALand.core = ALand.core || {};

ALand.core.curve = {

  //Densify control points into a smooth polyline that passes through every control point.
  //  points: [[x,y,z], …] (≥3 to curve; fewer returns the input)
  //  resM:   target output spacing in metres (default 2)
  //  cap:    max output points (default 256 — a gizmo/export budget, not a physics knob)
  //Returns fresh arrays (safe to mutate); consecutive duplicate controls are dropped first
  //(zero-length segments would collapse the knot spacing).
  catmullRom: function(points, resM, cap){
    if(!points || points.length < 3){
      var copy = []; for(var c = 0; c < (points ? points.length : 0); c++) copy.push(points[c].slice());
      return copy;
    }
    var res = (resM && resM > 0) ? resM : 2, CAP = cap || 256, i;
    var pts = [points[0]];
    for(i = 1; i < points.length; i++){
      var q = points[i], p = pts[pts.length - 1];
      if(Math.abs(q[0] - p[0]) + Math.abs(q[1] - p[1]) + Math.abs(q[2] - p[2]) > 1e-6) pts.push(q);
    }
    if(pts.length < 3){
      var flat = []; for(i = 0; i < pts.length; i++) flat.push(pts[i].slice());
      return flat;
    }
    function mirror(a, b){ return [2 * a[0] - b[0], 2 * a[1] - b[1], 2 * a[2] - b[2]]; }
    function dist(a, b){ var dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2]; return Math.sqrt(dx * dx + dy * dy + dz * dz); }
    function lerp(a, b, t){ return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
    //Phantom endpoints by mirroring so the spline passes through the real ends.
    var ext = [mirror(pts[0], pts[1])].concat(pts, [mirror(pts[pts.length - 1], pts[pts.length - 2])]);
    var lens = [], total = 0;
    for(i = 1; i < pts.length; i++){ var L = dist(pts[i - 1], pts[i]); lens.push(L); total += L; }
    var budget = Math.min(CAP, Math.max(pts.length, Math.ceil(total / res) + pts.length));
    var out = [pts[0].slice()];
    for(var s = 0; s < pts.length - 1; s++){
      var p0 = ext[s], p1 = ext[s + 1], p2 = ext[s + 2], p3 = ext[s + 3];
      //Centripetal knots: successive sqrt(chord) spacings.
      var t0 = 0;
      var t1 = t0 + Math.sqrt(dist(p0, p1));
      var t2 = t1 + Math.sqrt(dist(p1, p2));
      var t3 = t2 + Math.sqrt(dist(p2, p3));
      if(!(t1 > t0) || !(t2 > t1) || !(t3 > t2)){ out.push([p2[0], p2[1], p2[2]]); continue; }   //degenerate → straight hop
      var nSeg = Math.max(1, Math.min(64, Math.round(budget * (lens[s] / (total || 1)))));
      for(var k = 1; k <= nSeg; k++){
        var t = t1 + (t2 - t1) * (k / nSeg);   //k = nSeg lands exactly on the control point p2
        var A1 = lerp(p0, p1, (t - t0) / (t1 - t0));
        var A2 = lerp(p1, p2, (t - t1) / (t2 - t1));
        var A3 = lerp(p2, p3, (t - t2) / (t3 - t2));
        var B1 = lerp(A1, A2, (t - t0) / (t2 - t0));
        var B2 = lerp(A2, A3, (t - t1) / (t3 - t1));
        out.push(lerp(B1, B2, (t - t1) / (t2 - t1)));
      }
    }
    out[out.length - 1] = pts[pts.length - 1].slice();   //exact final endpoint (kill fp drift)
    return out;
  },

  //The shape a line emitter renders/exports with: densified when curve:'curve', raw controls
  //otherwise. One switch point so gizmos and export can never disagree.
  emitterShape: function(inst, resM, cap){
    if(inst && inst.curve === 'curve' && inst.points && inst.points.length >= 3){
      return this.catmullRom(inst.points, resM, cap);
    }
    var out = [], pts = (inst && inst.points) || [];
    for(var i = 0; i < pts.length; i++) out.push(pts[i].slice());
    return out;
  }
};

//Node (tests) — mirror the acoustics.js loading convention.
if(typeof module !== 'undefined' && module.exports) module.exports = ALand.core.curve;
