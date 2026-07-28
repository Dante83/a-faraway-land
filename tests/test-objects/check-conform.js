//check-conform — the terrain-conform displacement.
//
//THE INVARIANT: a conforming object's BASE lands exactly on the terrain under each of its
//vertices, and that following fades to precisely nothing by `blendM` metres up, so the mesh's
//silhouette above the band is bit-identical to the unconformed mesh. Break the first half and
//grass floats on slopes (the bug this feature exists to kill); break the second and a tuft's tips
//smear sideways as the ground rolls under them.
//
//This drives common.js's CPU mirror of ObjectMaterial's alandConformDY. The two are the same
//arithmetic on purpose — the GLSL cannot be run here, so the mirror is the contract, and any edit
//to one must be made to the other.
const C = require('./common.js');

//A tuft standing at world (10, 0, 20) on ground that rises 0.4 m to the +x/+z corner. Its origin
//sits at the ground (baseOffsetM = 0, i.e. the mesh's own minY is 0).
const conform = {
  on: true,
  spanM: 1.0,          //footprint the quad covers
  blendM: 0.3,         //conform fades out 30 cm above the base
  baseOffsetM: 0,
  //(−x,−z) (+x,−z) (−x,+z) (+x,+z), relative to the ground under the origin
  H: [-0.2, 0.0, 0.0, 0.2]
};
const OX = 10, OY = 5, OZ = 20;   //instance origin; OY is where its transform dropped it

//--- 1. the base welds to the ground -------------------------------------------------------
//A vertex at the very bottom of the mesh should be displaced by exactly the terrain height under
//it — that IS "the grass touches the ground".
C.check(C.near(C.conformDY(conform, OX - 0.5, OY, OZ - 0.5, OX, OY, OZ), -0.2),
        'base vertex at the −x/−z corner takes the full corner height (−0.20 m)');
C.check(C.near(C.conformDY(conform, OX + 0.5, OY, OZ + 0.5, OX, OY, OZ), 0.2),
        'base vertex at the +x/+z corner takes the full corner height (+0.20 m)');
C.check(C.near(C.conformDY(conform, OX, OY, OZ, OX, OY, OZ), 0),
        'base vertex at the centre of a saddle takes zero (the four corners cancel)');

//--- 2. bilinear, not nearest --------------------------------------------------------------
//Halfway along +x at the −z edge is halfway between the two −z corners.
C.check(C.near(C.conformDY(conform, OX, OY, OZ - 0.5, OX, OY, OZ), -0.1),
        'midpoint of the −z edge interpolates its two corners (−0.10 m)');

//--- 3. the blend band closes exactly ------------------------------------------------------
//At blendM the displacement must be ZERO, not merely small: anything else means the top of the
//mesh is still being dragged around by the terrain.
C.check(C.conformDY(conform, OX + 0.5, OY + conform.blendM, OZ + 0.5, OX, OY, OZ) === 0,
        'a vertex exactly at the blend height is displaced by zero');
C.check(C.conformDY(conform, OX + 0.5, OY + 5, OZ + 0.5, OX, OY, OZ) === 0,
        'a vertex far above the blend height is untouched');

//Monotone decay through the band — no overshoot, no ringing.
let prev = Infinity, monotone = true;
for(let i = 0; i <= 10; i++){
  const v = C.conformDY(conform, OX + 0.5, OY + (i / 10) * conform.blendM, OZ + 0.5, OX, OY, OZ);
  if(v > prev + 1e-9) monotone = false;
  prev = v;
}
C.check(monotone, 'displacement decays monotonically from the base to the blend height');
C.check(C.near(C.conformDY(conform, OX + 0.5, OY + conform.blendM / 2, OZ + 0.5, OX, OY, OZ),
               0.2 * 0.5, 1e-9),
        'halfway up the band is half the base displacement (smoothstep midpoint)');

//--- 4. the off switch really is off --------------------------------------------------------
//The attribute's .x carries the on flag precisely so an unbound instanced attribute (which WebGL
//reads as the generic default (0,0,0,1)) means OFF rather than "on with a zero span".
const off = { on: false, spanM: 1, blendM: 0.3, baseOffsetM: 0, H: [1, 1, 1, 1] };
C.check(C.conformDY(off, OX, OY, OZ, OX, OY, OZ) === 0, 'conform off displaces nothing');

//--- 5. flat ground is a no-op --------------------------------------------------------------
//An object on level ground must not move at all, or every prop in a flat world shifts the day
//this feature ships.
const flat = { on: true, spanM: 1, blendM: 0.3, baseOffsetM: 0, H: [0, 0, 0, 0] };
let flatMax = 0;
for(let i = 0; i <= 8; i++){
  for(let j = 0; j <= 8; j++){
    const v = C.conformDY(flat, OX - 0.5 + i / 8, OY, OZ - 0.5 + j / 8, OX, OY, OZ);
    flatMax = Math.max(flatMax, Math.abs(v));
  }
}
C.check(flatMax === 0, 'flat terrain displaces nothing anywhere on the footprint');

//--- 6. the base offset finds the mesh's BASE, not its origin --------------------------------
//A mesh modelled around its centre has minY < 0, so its base sits BELOW the instance origin. The
//blend must measure from that base — otherwise a centre-pivoted asset conforms from its waist.
const centred = { on: true, spanM: 1, blendM: 0.3, baseOffsetM: -0.5, H: [0, 0, 0, 0.4] };
C.check(C.near(C.conformDY(centred, OX + 0.5, OY - 0.5, OZ + 0.5, OX, OY, OZ), 0.4),
        'a centre-pivoted mesh takes full displacement at its own base, half a metre below origin');
C.check(C.conformDY(centred, OX + 0.5, OY - 0.5 + 0.3, OZ + 0.5, OX, OY, OZ) === 0,
        '…and closes its band 30 cm above THAT base, not above the origin');

//--- 7. vertices outside the footprint clamp rather than extrapolate ------------------------
//A wide mesh on a small quad must not run away to absurd heights at its edges.
C.check(C.near(C.conformDY(conform, OX + 50, OY, OZ + 50, OX, OY, OZ), 0.2),
        'a vertex beyond the quad clamps to the corner value instead of extrapolating');

//--- 8. the local-up identity the shader relies on -------------------------------------------
//The displacement is computed in WORLD metres but applied to three's LOCAL `transformed`, so the
//shader needs M⁻¹·(0,1,0). It does not compute an inverse: GLSL ES 1.00 has neither inverse() nor
//transpose(), so it uses the identity M⁻¹ = Mᵀ/s², which holds only for rotation × UNIFORM scale
//— exactly what an instance transform is. Mᵀ·(0,1,0) is the y component of each column, hence the
//three swizzles in CONFORM_APPLY. If instances ever grow non-uniform scale, this is what breaks.
//
//Column-major like GLSL: m[c][r].
function mul3(m, v){
  return [m[0][0] * v[0] + m[1][0] * v[1] + m[2][0] * v[2],
          m[0][1] * v[0] + m[1][1] * v[1] + m[2][1] * v[2],
          m[0][2] * v[0] + m[1][2] * v[1] + m[2][2] * v[2]];
}
//A yaw of 0.7 rad, tilted 0.3 rad about x, scaled 2.5 — a plausible scattered tuft.
function rotScale(yaw, pitch, s){
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  //Ry then Rx, columns in GLSL order.
  const c0 = [cy, 0, -sy];
  const c1 = [sy * sp, cp, cy * sp];
  const c2 = [sy * cp, -sp, cy * cp];
  return [c0.map(v => v * s), c1.map(v => v * s), c2.map(v => v * s)];
}
const M = rotScale(0.7, 0.3, 2.5);
//What the shader computes: vec3(m[0].y, m[1].y, m[2].y) / s²
const s2 = M[1][0] * M[1][0] + M[1][1] * M[1][1] + M[1][2] * M[1][2];
const shaderUp = [M[0][1] / s2, M[1][1] / s2, M[2][1] / s2];
//What it must equal: the local direction that maps to world +Y under M.
const backToWorld = mul3(M, shaderUp);
C.check(C.near(backToWorld[0], 0, 1e-12) && C.near(backToWorld[1], 1, 1e-12) && C.near(backToWorld[2], 0, 1e-12),
        `M · (Mᵀ(0,1,0)/s²) recovers world +Y exactly — the shader's inverse-free local-up is right`);
C.check(C.near(s2, 2.5 * 2.5, 1e-12), 's² read off a single matrix column is the instance scale squared');

C.finish();
