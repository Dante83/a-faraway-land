//check-aliasing.js — rotate/scale stamp quality vs the PRE-FIX BrushEngine (loaded
//from `git show <ref>:...`, default HEAD). Two regressions:
//  1. Rotating a sharp ridge 45° must come out substantially smoother than the old
//     160-cell nearest-sampled source grid produced (roughness = mean squared
//     Laplacian over the stamped region).
//  2. Scaling a sharp-edged plateau to 0.4 must keep the destination feather band
//     ≈ the authored width (the old source-space feather compressed to feather×scale).
const { execSync } = require('child_process');
const C = require('./common');

const ref = process.argv[2] || 'HEAD';
const oldSrc = execSync(`git show ${ref}:src/js/runtime/tools/BrushEngine.js`,
  { cwd: C.ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

const NEW = C.loadRuntime();
const OLD = C.loadRuntime({ 'src/js/runtime/tools/BrushEngine.js': oldSrc });

//--- 1: rotation roughness ----------------------------------------------------------
//The old bug needs a selection WIDER than the fixed 160-cell source grid to show
//(coarser-than-texel grid ⇒ pre-blur + nearest-sample stair-steps), so the selection
//spans ~196 m of the 256 m world.
const ramp = (wx, wz) => 0.2 + 0.25 * (wz / 256);
const ridge = (wx, wz) => {
  if(wx < 32 || wx > 224 || wz < 32 || wz > 224) return 0;   //keep it inside the selection
  return 0.2 * Math.max(0, 1 - Math.abs(wx - 128) / 10);     //sharp triangular crest
};
const rotSel = { shapes: [{ kind: 'rect', op: 'add', feather: 10, minX: 30, minZ: 30, maxX: 226, maxZ: 226 }] };

function rotateRidge(runtime){
  const w = C.makeWorld(runtime, ramp, ridge);
  w.engine.applySelectionTransform({
    field: w.field, selection: JSON.parse(JSON.stringify(rotSel)), pivotX: 128, pivotZ: 128,
    dx: 0, dz: 0, angle: Math.PI / 4, scale: 1, mode: 'duplicate'
  });
  //Mean squared Laplacian over the central stamped area (the rotated ridge runs
  //diagonally through it; stay clear of the world edges).
  let sum = 0, n = 0;
  for(let wz = 80; wz <= 176; wz += 1){
    for(let wx = 80; wx <= 176; wx += 1){
      const c = C.readLod0(w, wx, wz);
      const l = C.readLod0(w, wx - 1, wz), r = C.readLod0(w, wx + 1, wz);
      const u = C.readLod0(w, wx, wz - 1), d = C.readLod0(w, wx, wz + 1);
      const lap = (l + r + u + d) - 4 * c;
      sum += lap * lap; n++;
    }
  }
  return sum / n;
}

const roughOld = rotateRidge(OLD), roughNew = rotateRidge(NEW);
C.check(roughNew < roughOld * 0.5, '45° rotation is ≥2× smoother than pre-fix',
  `old ${roughOld.toExponential(3)} new ${roughNew.toExponential(3)}`);

//--- 2: scale-down feather width ----------------------------------------------------
//The plateau extends well past the selection so the source content is CONSTANT across
//the whole feather band — the destination edge profile is then purely the mask ramp.
//(A smoothstep crosses 10%/90% over ~0.61 of the band, so the authored 12 m feather
//reads as ≈7.3 m here; the old source-space feather compressed to 12×0.4 ≈ 2.9 m.)
const plateau = (wx, wz) => (wx >= 55 && wx <= 145 && wz >= 55 && wz <= 145) ? 0.2 : 0;
const sclSel = { shapes: [{ kind: 'rect', op: 'add', feather: 12, minX: 70, minZ: 70, maxX: 130, maxZ: 130 }] };

function scaledEdgeWidth(runtime){
  const w = C.makeWorld(runtime, ramp, plateau);
  w.engine.applySelectionTransform({
    field: w.field, selection: JSON.parse(JSON.stringify(sclSel)), pivotX: 100, pivotZ: 100,
    dx: 90, dz: 0, angle: 0, scale: 0.4, mode: 'duplicate'
  });
  //Scanline through the stamped copy (centre (190,100), dest rect 178..202): find where
  //the plateau contribution rises through 10% / 90% of its height on the left edge.
  const base = wx => ramp(wx, 100);
  let x10 = null, x90 = null;
  for(let wx = 160; wx <= 190; wx += 0.25){
    const v = C.readLod0(w, wx, 100) - base(wx);
    if(x10 === null && v >= 0.02) x10 = wx;
    if(x90 === null && v >= 0.18){ x90 = wx; break; }
  }
  return (x10 !== null && x90 !== null) ? (x90 - x10) : -1;
}

const widthOld = scaledEdgeWidth(OLD), widthNew = scaledEdgeWidth(NEW);
C.check(widthNew > 0, 'scaled stamp edge found', `width ${widthNew.toFixed(2)}m`);
C.check(widthNew > widthOld * 1.5, 'scale-0.4 feather band no longer collapses',
  `old ${widthOld.toFixed(2)}m new ${widthNew.toFixed(2)}m (authored 12m)`);
C.check(widthNew > 4.5 && widthNew < 14, 'scale-0.4 feather band ≈ authored width',
  `${widthNew.toFixed(2)}m vs authored 12m (≈7.3m expected at 10–90%)`);

C.finish();
