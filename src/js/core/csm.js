//core/csm — the sun's cascaded shadow map, EVSM flavour. THE MATH, none of the THREE.
//
//This file is the reference implementation of everything the GPU does for object sun
//shadows: how a cascade is fitted to the camera, when it must be re-rendered, and how a
//fragment reads the moments back out. runtime/terrain/TerrainSunCSM.js is the THREE glue
//that renders into the targets; terrain.frag and ObjectMaterial's injected chunk are the
//two receivers. All three transcribe the functions below — tests/test-lighting/sun-csm.js
//pins the GLSL back against them, so if you change the math here, change it in all three.
//
//WHY EVSM AND NOT A DEPTH MAP (the same argument a-water made, for a different reason).
//A depth-comparison shadow map answers "is the caster nearer than me?" with a binary
//test, so it needs a bias, and a bias is a resolution-dependent lie: too small and every
//lit surface stipples itself with acne, too large and objects levitate over their own
//shadows. EVSM stores four exponentially-warped depth MOMENTS instead, blurs them (a
//blur of a depth map is nonsense; a blur of moments is a valid statistic), and evaluates
//Chebyshev's inequality to get a probabilistic bound. Sub-texel depth jitter becomes a
//soft gradient rather than a binary flip, so there is no bias to tune and the filter is a
//real filter — the shadow is soft because we blurred a distribution, not because we
//averaged nine yes/no answers.
//
//WHAT CASTS. Objects only. The terrain never rasterizes into a cascade: it is a static
//heightfield, so its own sun shadow is a closed-form lookup (HorizonShadow), which costs
//nothing per frame and has no cascade to fall out of. The two shadows cover DISJOINT
//casters and therefore MULTIPLY — see terrain.frag's dir-light loop.
//
//CONVENTION, and it is the one that bites: `sunDir` here is the direction TOWARD the sun
//(the same vector three.js hands the shader as directionalLights[i].direction, and the
//same one HorizonShadow.sunAngles takes). Light travels along -sunDir. a-water's CSM uses
//the opposite convention; do not copy its signs.

ALand.core = ALand.core || {};

(function(){
  var C = {};

  C.DEFAULTS = {
    //Warp constant. Bigger = a TIGHTER Chebyshev bound = less light bleed to crush later.
    //The caster and BOTH receivers must agree on this exactly.
    //
    //⚠ 5.0 IS THE HALF-FLOAT CEILING, NOT THE FLOAT32 ONE, and this comment used to say the
    //opposite. The bound is on the second moment: E[exp(2c z)] must stay in range, so
    //  half-float  65504  -> c < ln(65504)/2 =  5.54
    //  float32    3.4e38  -> c < ln(3.4e38)/2 = 44.36
    //and TerrainSunCSM allocates `type: THREE.FloatType` — 32-bit. So 5.0 is sized for a
    //format this does not use, and at c=5 the warp spans only 1..148: EVSM degenerates toward
    //plain VSM, the bound goes loose, and `lightBleed` below has to crush the bottom fifth of
    //the penumbra to black to hide the bleed. On screen that is a hard core with a compressed,
    //ringing transition instead of a soft edge. (a-water landing on 5.0 independently is not
    //corroboration — check what IT allocates before borrowing the number back.)
    //
    //⚠ NOT SIMPLY RAISEABLE TO 44, because ONE constant serves both moments here — exp(c z) and
    //-exp(-c z). Raising it sharpens the positive half and drives the negative half under
    //`minVariance`, whose floor saturates that bound at "lit" and quietly turns EVSM4 into
    //EVSM2. The textbook fix is SEPARATE exponents (the usual float32 pair is 42 positive /
    //5 negative), which means splitting params.x and touching both receivers' GLSL — terrain's
    //is GENERATED, so that needs a create-shader.py run, which is Dante's to make.
    //Sweep it first with `ALand.debug.csmTune({expC: n})`, which reaches the caster, the
    //prefill quad and both receivers at once, and look at an actual shadow edge.
    expC: 5.0,
    //Floor on the variance. Zero variance (every texel in the blur footprint at the same
    //depth) makes Chebyshev degenerate into the binary comparison we came here to escape.
    minVariance: 1e-4,
    //Final linstep that crushes the residual VSM light bleed to black.
    lightBleed: 0.2,
    //THE BLUR REACH IS THE SMALLEST CASTER YOU CAN SHADOW WITH. Learn this one the way we
    //did (2026-07-14, Dante's hollow pot shadows):
    //
    //A blurred texel is a MIX of the caster's moments and the empty far-plane baseline. The
    //warp is exponential, so that baseline (exp(c·1) = 148 at c = 5) outweighs any real
    //occluder (exp(c·0.5) ≈ 12) by an order of magnitude — a texel only 14% contaminated by
    //it already reads M1 > the receiver's depth, i.e. FULLY LIT. So the blur EATS a shadow
    //inward from its silhouette, and any caster whose footprint in the map is not much wider
    //than the kernel loses its shadow ENTIRELY.
    //
    //a-water blurs 8 texels each side (9 taps, STRIDE 2) because its casters are wave crests
    //metres across — it never notices. On land the caster is a 30 cm pot, and at 4.7 cm texels
    //that kernel is WIDER THAN THE POT: the shadow vanished.
    //
    //The reach is measured in TEXELS, so the real lever is the texel — see `cascades` below.
    //With a 0.8 cm near texel, 4 texels of reach is a 3 cm penumbra: soft enough to hide the
    //texel grid, still an eighth of a pot's footprint.
    blurStride: 1,
    //The floor under the elevation correction above, as a fraction of blurStride. 0.35 keeps
    //cascade 0 at 1.4 texels of reach with the sun on the horizon — still wider than the grid
    //it exists to hide — while letting the correction do its full work down to ~20 degrees.
    blurMinFrac: 0.35,
    blurWeights: [0.227027, 0.194595, 0.121622, 0.054054, 0.016216],   //9 taps, reach 4 texels
    //Reach in texels (4), plus a texel of slack: the inset that keeps a fragment's kernel
    //footprint inside the cascade it reads, so cascade-edge fragments fall through to the
    //next one instead of sampling contaminated moments.
    blurTexels: 5.0,
    //Fraction of a cascade's half-extent spent cross-fading into the next one. Cascades
    //have different texel sizes; without a fade the swap is a visible seam in the ground.
    fadeFraction: 0.2,
    //Re-render a cascade when the sun has moved more than this. Nothing else in an
    //a-land scene moves, so this (plus camera texel-crossing) is the whole update rule.
    //
    //0.1°, NOT 0.5° — sized against the editor's sun slider, and the difference is visible
    //(③d, 2026-07-14). A drag moves the sun ~0.25°/frame; with a 0.5° threshold the shadows
    //re-render in ~0.5° steps, and a 0.5° step at a 40° sun slides an 8 m tree's shadow
    //~15 cm AT ONCE — every soft edge visibly jumps ("flickers") instead of gliding. At
    //0.1° a drag re-renders every frame and the motion is continuous. At rest the threshold
    //never trips, so the idle cost is still zero; a slow game-time sun (a-starry-sky) just
    //re-renders a little more often, which the amortization absorbs.
    sunEpsDeg: 0.1,
    //Slack in the depth slab, metres, on top of the terrain relief the caller declares — the
    //room a caster has to stick UP out of the terrain before it falls out of the frustum and
    //stops casting (a tree whose shadow vanished). This 64 is only the FALLBACK: a caller that
    //knows its casters should pass the tallest ACTUAL one (TerrainSunCSM measures it from the
    //caster bounding boxes). A 64 m pad for a scene of 2 m rocks is not free — it is the ③e
    //blockiness: the slab has to be deep enough for the tallest thing it might hold, and a
    //rock spanning 0.6% of a 330 m slab has no depth precision left, so near noon its short
    //CONTACT shadow (where receiver depth ~= occluder depth, Chebyshev's touchiest regime)
    //floors to a hard binary compare and goes blocky. The pad, like the relief, wants to be
    //the honest minimum — see TerrainSunCSM._rebuildCasters and the director's reliefProvider.
    slabPad: 64.0,
    //THE TEXEL IS THE WHOLE GAME, and a-land's casters are SMALL. a-water's cascades are sized
    //for wave crests — metres wide, so a 5 cm texel is luxury. Our caster is a 30 cm pot on a
    //hillside, and it has to survive both the blur (above) and the eye. My first cut inherited
    //water's sizing (96 m near cascade → 4.7 cm) and Dante got exactly what that buys: blocky,
    //hard-edged shadows near the camera that dissolve as soon as the object crosses into the
    //next cascade.
    //
    //So the near cascade is SMALL and DENSE: 48 m over 4096² = **1.17 cm/texel**, 4× finer.
    //A pot's shadow is then ~40 texels across (it was 6), which is enough to be a shape rather
    //than a staircase, and enough that a 4-texel blur reads as a soft edge instead of an eraser.
    //
    //KNOW THE CUTOFF THIS BUYS, because it is the honest limit of the whole approach: a caster
    //erodes away once the blur reach approaches its footprint. That is a shadow LOD, not a bug —
    //but it IS why small shadows fade with distance, and it is why cascade 1 is 4096² and not
    //2048² (③d, 2026-07-14): at 9.4 cm texels the double-sided reach was 75 cm, wider than a
    //trunk or a leaf cluster (~40 cm), so a TREE kept only its fat canopy blob in cascade 1 —
    //and the c0↔c1 cross-fade band then blended a crisp shadow against a missing one, which
    //read as a chunky, lightened inner edge. At 4.7 cm those casters survive. Whatever is
    //still thinner than ~40 cm stops casting past cascade 1's fade — if that ever matters,
    //the texel, not the kernel, is the lever.
    //
    //THE FAR CASCADE IS 8192², and that is the whole reason distant object shadows stay put
    //(③f, 2026-07-14). The blur reach is measured in TEXELS, so at the old 1024 m/2048² (50 cm
    //texel) the 4-texel reach was 2 METRES — wider than a 1 m rock, so its shadow was eaten
    //ENTIRELY (Dante's "fades with distance"), and any shadow that did survive had its contact
    //edge pulled ~2 m off the caster's foot (Peter-panning: the object floats over a detached
    //shadow). 8192² brings the far texel to 12.5 cm, the reach to 50 cm, and a 1 m rock keeps a
    //clean, attached shadow all the way to 1024 m. Cascade 1 stays 192 m/4096² (4.7 cm) — NOT
    //widened — because its 4-texel reach (18.8 cm) has to stay under a 40 cm trunk (§9, the ③d
    //invariant); a 6 cm texel would erode trees again. Whatever is past 1024 m, or a trunk seen
    //in the 12.5 cm far cascade, is the honest shadow LOD.
    //
    //VRAM: RGBA32F, so 8192² = 1074 MB, 4096² = 268 MB, 2048² = 67 MB. 268 + 268 + 1074 maps,
    //plus a blur scratch per distinct size (268 + 1074) ≈ **2.95 GB**. A deliberate, large
    //number, chosen with Dante for the look: the target is a 4070-class card and up ([[a-land
    //project]], 12 GB). To come down, drop the far cascade to 4096² (25 cm texel, saves ~1.6 GB
    //— rocks keep a shadow but with a ~50 cm Peter-pan gap at the far edge) or to 512 m/4096²
    //(12.5 cm but only half the reach). Constructor option.
    //THE TEXEL IS THE THINNEST CASTER YOU CAN SHADOW, via the blur reach above: a caster
    //narrower than blurTexels x texel loses its shadow to the kernel. At the old 48 m near
    //cascade that reach was 5.9 cm, which is wider than a grass blade and about as wide as
    //a child's forearm — so grass cast nothing and a character's limbs came out patchy and
    //blocky. Halving an extent halves the texel for free (same map, same memory), so the
    //near cascade now buys silhouette accuracy with range it was spending on ground the
    //next cascade covers anyway.
    //
    //The cost is bigger steps between cascades (16->96 is 6x, 96->1024 is 10.7x, against
    //4x and 5.3x before), so the cross-fade bands work harder. If a transition ever shows,
    //the honest fix is a FOURTH cascade rather than widening these again — note that means
    //touching both receivers, which hardcode u_csmMap0..2.
    cascades: [
      {extent: 16.0,   mapSize: 4096},   //0.39 cm/texel — 2.0 cm blur reach: grass, fingers
      {extent: 96.0,   mapSize: 4096},   //2.34 cm/texel — trees, walls, mid distance
      {extent: 1024.0, mapSize: 8192}    //12.5 cm/texel — distant rocks/buildings, to 1 km
    ]
  };

  //--- the moments (caster side) --------------------------------------------------------
  //z is the fragment's depth in the light's clip space, [0,1]. The negative warp is STORED
  //negative so that both warps are monotonically increasing in z — which is what makes it
  //legal to bilinear-filter and Gaussian-blur them.
  C.moments = function(z, expC){
    var c = (expC == null) ? C.DEFAULTS.expC : expC;
    var pos = Math.exp(c * z);
    var neg = -Math.exp(-c * z);
    return [pos, pos * pos, neg, neg * neg];
  };

  //--- the bound (receiver side) --------------------------------------------------------
  //Chebyshev's inequality: given the mean and the second moment of the occluder depths in
  //this texel's neighbourhood, the probability that a receiver at depth d is lit is at
  //most variance / (variance + (d - mean)^2). At or in front of the mean, fully lit.
  C.chebyshev = function(m1, m2, d, minVar){
    if(d <= m1) return 1.0;
    var variance = Math.max(m2 - m1 * m1, (minVar == null) ? C.DEFAULTS.minVariance : minVar);
    var diff = d - m1;
    return variance / (variance + diff * diff);
  };

  C.reduceLightBleed = function(p, k){
    if(k == null) k = C.DEFAULTS.lightBleed;
    return Math.min(1, Math.max(0, (p - k) / (1 - k)));
  };

  //The whole receiver, given the four (already filtered/blurred) moments and the
  //fragment's light-space depth. `m` is [M1+, M2+, M1-, M2-].
  //
  //THE NO-OCCLUDER GUARD, which looks like a hack and is not: a real occluder has
  //z in [0,1], so its M1 = E[exp(c·z)] >= exp(0) = 1, and a Gaussian blur is a convex
  //average, which preserves that floor. M1 < 1 is therefore IMPOSSIBLE for a real
  //occluder and can only be the empty-target clear baseline (which the renderer's
  //premultiplied alpha collapses toward exp(-c)). Reading it as "fully lit" is exactly
  //right, and it cannot mask any genuine shadow.
  C.evsmShadow = function(m, z, opts){
    opts = opts || {};
    var c   = (opts.expC == null)        ? C.DEFAULTS.expC        : opts.expC;
    var mv  = (opts.minVariance == null) ? C.DEFAULTS.minVariance : opts.minVariance;
    var lb  = (opts.lightBleed == null)  ? C.DEFAULTS.lightBleed  : opts.lightBleed;
    if(m[0] < 0.999) return 1.0;
    var dPos =  Math.exp( c * z);
    var dNeg = -Math.exp(-c * z);
    var pPos = C.chebyshev(m[0], m[1], dPos, mv);
    var pNeg = C.chebyshev(m[2], m[3], dNeg, mv);
    return C.reduceLightBleed(Math.min(pPos, pNeg), lb);
  };

  //--- contact hardening (variance soft shadows) ------------------------------------------
  //A shadow's penumbra grows with the distance between the OCCLUDER and the RECEIVER: a
  //tree's shadow is knife-sharp at its own trunk and metres wide on a hillside behind it.
  //A blur in the shadow map cannot express that — its width is a constant number of texels,
  //so within a cascade every shadow is equally soft and the softness STEPS at each cascade
  //boundary. That is why a-land's distant trees cast crisp shadows on far mountains.
  //
  //PCSS is the usual answer, and it is the wrong one here: it is built for PCF maps and
  //spends its budget on a blocker SEARCH, looping the map to find the average occluder.
  //A moments pipeline already knows that number. Over a footprint,
  //
  //   M1  =  P * E[warped depth | lit]  +  (1 - P) * E[warped depth | occluded]
  //
  //with P the Chebyshev bound. Taking the lit population as sitting at the receiver (the
  //standard estimate — a lit sample is by definition no nearer the light) leaves the
  //occluder term as plain algebra. No search, one extra unwarp.
  //
  //The variable-width filter is then free too: EVSM moments are LINEARLY FILTERABLE — the
  //entire reason the format was chosen — so a mip of the moment texture is a legitimately
  //wider average of the same moments. Pick the mip whose footprint matches the penumbra
  //and the filter costs one textureLod instead of a kernel.

  //The sun's angular DIAMETER in radians (~0.53 degrees). Penumbra width is very nearly
  //this times the occluder-receiver gap, which is ~9 mm of softening per metre of gap.
  C.SUN_ANGULAR = 0.0093;
  //Never soften past this. Mips beyond it buy nothing visible and start pulling in
  //occluders from far outside the penumbra, which reads as a shadow leaking sideways.
  C.MAX_PENUMBRA_MIP = 5.0;

  //Average occluder depth in [0,1], or null when the footprint has no usable occluder.
  //`dWarped` is the receiver's depth through the same warp the moments used.
  C.blockerDepth = function(m1, pLit, dWarped, expC){
    var c = (expC == null) ? C.DEFAULTS.expC : expC;
    //Fully (or almost fully) lit: there is no occluder to measure, and the division below
    //would amplify float noise into a wild depth.
    if(pLit > 0.99) return null;
    var warped = (m1 - pLit * dWarped) / (1.0 - pLit);
    if(!(warped > 0)) return null;
    var z = Math.log(warped) / c;
    if(!(z >= 0 && z <= 1)) return null;
    return z;
  };

  //Penumbra width in TEXELS of this cascade, from the depth gap between blocker and
  //receiver. `slabM` is the cascade's depth slab in metres, `texelM` its texel in metres.
  C.penumbraTexels = function(zRecv, zBlocker, slabM, texelM, angular){
    var gap = (zRecv - zBlocker) * slabM;
    if(!(gap > 0) || !(texelM > 0)) return 0;
    return gap * ((angular == null) ? C.SUN_ANGULAR : angular) / texelM;
  };

  //Mip whose footprint matches `texels` of penumbra, given the base blur already spans
  //`baseTexels` at mip 0. Below that the shadow is as sharp as the map can draw it.
  C.penumbraMip = function(texels, baseTexels, maxMip){
    var base = (baseTexels == null) ? C.DEFAULTS.blurTexels : baseTexels;
    var cap = (maxMip == null) ? C.MAX_PENUMBRA_MIP : maxMip;
    if(!(base > 0) || !(texels > base)) return 0;
    var lod = Math.log(texels / base) / Math.LN2;
    return lod > cap ? cap : lod;
  };

  //--- cascade selection ----------------------------------------------------------------
  //Inset, in UV, that keeps a fragment's blur footprint inside the cascade it reads.
  //--- the blur's reach ON THE GROUND ---------------------------------------------------
  //THE BLUR IS MEASURED IN THE MAP AND SEEN ON THE GROUND, and at a low sun those are not the
  //same length. The shadow camera looks along the sun, so at 14 degrees of altitude its image
  //plane is nearly PERPENDICULAR to the ground: a 2 cm kernel in the map smears 8.3 cm across
  //the grass, and cascade 1's 11.7 cm becomes 49 cm. That is the "peter-panning" — the shadow
  //is not offset by a bias constant, it is blurred sideways off its caster's feet, by an amount
  //nothing in the config knows about.
  //
  //IT IS ALSO ANISOTROPIC, which is why this returns a factor PER AXIS rather than one scalar.
  //The camera's right vector is horizontal and its offsets land on the ground 1:1; only the
  //axis carrying the vertical component stretches. Blurring both axes less would over-sharpen
  //across the shadow while fixing it along the shadow.
  //
  //THE MATH. Offsetting a point by `a` in the light's image plane and tracing back down the
  //light direction L to the horizontal plane displaces it by  a - L * (a.y / L.y),  so the
  //stretch is the length of that. Sign-agnostic in L (the ratio flips twice), and it reduces to
  //the two cases you can check by eye: a horizontal axis gives 1, and the tilted axis of a
  //camera built from world-up gives exactly 1/sin(altitude).
  //
  //⚠ NEVER RETURNS ZERO STRIDE. A kernel narrower than a texel stops hiding the sampling grid
  //and the silhouette goes back to stair-steps — which is the artifact the blur is there for.
  //At sunset the stretch diverges, so the correction is clamped rather than trusted.
  C.groundStretch = function(axis, L){
    if(!axis || !L) return 1;
    var ly = L.y;
    if(Math.abs(ly) < 1e-6) return Infinity;      //light in the horizontal plane: no ground hit
    var k = axis.y / ly;
    var x = axis.x - L.x * k, y = axis.y - L.y * k, z = axis.z - L.z * k;
    var len = Math.sqrt(x * x + y * y + z * z);
    return len < 1e-6 ? 1 : len;
  };

  //Per-axis blur stride that holds the GROUND reach constant. `minFrac` floors each axis at a
  //fraction of the nominal stride so a low sun cannot blur to nothing.
  C.blurStrides = function(right, up, L, stride, minFrac){
    var s = (stride == null) ? C.DEFAULTS.blurStride : stride;
    var lo = s * ((minFrac == null) ? C.DEFAULTS.blurMinFrac : minFrac);
    function one(axis){
      var st = C.groundStretch(axis, L);
      if(!isFinite(st) || st <= 0) return lo;
      return Math.min(s, Math.max(lo, s / st));
    }
    return {x: one(right), y: one(up)};
  };

  C.marginUV = function(mapSize, blurTexels){
    return ((blurTexels == null) ? C.DEFAULTS.blurTexels : blurTexels) / mapSize;
  };

  //`sc` is the fragment in the cascade's shadow space: xy in [0,1] UV, z in [0,1] depth.
  //Both ends of z matter — a fragment BEHIND the light's near plane has junk depth and
  //would otherwise read as lit.
  C.contains = function(sc, marginUV){
    return sc[0] >= marginUV && sc[0] <= 1 - marginUV &&
           sc[1] >= marginUV && sc[1] <= 1 - marginUV &&
           sc[2] >= 0 && sc[2] <= 1;
  };

  //1 well inside the cascade, ramping to 0 at the kernel-clipped edge: the weight of THIS
  //cascade against the next coarser one.
  C.fadeWeight = function(sc, marginUV, fadeFraction){
    var ff = (fadeFraction == null) ? C.DEFAULTS.fadeFraction : fadeFraction;
    var d = Math.min(Math.min(sc[0] - marginUV, (1 - marginUV) - sc[0]),
                     Math.min(sc[1] - marginUV, (1 - marginUV) - sc[1]));
    var w = ff * (0.5 - marginUV);
    return Math.min(1, Math.max(0, d / w));
  };

  //--- fitting a cascade ----------------------------------------------------------------
  //The light's orthonormal basis. fwd is the direction light TRAVELS (-sunDir), so a
  //caster's depth grows along it. Degenerate when the sun is at the zenith, where "right"
  //is undefined — pick +X and move on, the shadows are directly underfoot anyway.
  C.basis = function(sunDir){
    var fx = -sunDir.x, fy = -sunDir.y, fz = -sunDir.z;
    var fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    //right = worldUp × fwd
    var rx = 1 * fz - 0 * fy, ry = 0 * fx - 0 * fz, rz = 0 * fy - 1 * fx;
    var rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if(rl < 1e-6){ rx = 1; ry = 0; rz = 0; rl = 1; }
    rx /= rl; ry /= rl; rz /= rl;
    //up = fwd × right
    var ux = fy * rz - fz * ry, uy = fz * rx - fx * rz, uz = fx * ry - fy * rx;
    var ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    return {fwd: {x: fx, y: fy, z: fz},
            right: {x: rx, y: ry, z: rz},
            up: {x: ux / ul, y: uy / ul, z: uz / ul}};
  };

  //Fit one cascade around `pivot` (world) for a sun at `sunDir`.
  //
  //TEXEL SNAPPING is the reason this function exists and is not three lines inline. The
  //cascade follows the camera; if its centre slides continuously, every shadow texel
  //resamples the caster slightly differently each frame and the shadow edges CRAWL. So the
  //pivot is snapped to whole texels of the cascade's own lateral grid, which makes the
  //sampling lattice stationary in world space and the crawl disappears. It is also, for
  //free, the amortization signal: if the snapped pivot did not change, the cascade did not
  //change, and we can skip re-rendering it entirely.
  //
  //THE DEPTH SLAB is where the land version diverges from the water one. a-water can size
  //the slab from the wave height because its casters all sit on one plane; a-land's
  //casters sit on TERRAIN, so a tree on a ridge 300 m above the camera is a legitimate
  //caster whose depth is nowhere near the camera's. `relief` (metres, half-range of the
  //terrain the cascade covers, from the world's verticalRange) is what keeps it inside the
  //frustum. The lateral term still needs the sun-elevation factor — but it is the RECEIVER
  //reach (half·cotθ), not the caster's projected width; see the halfDepth line below (③g).
  C.fit = function(cascade, sunDir, pivot, opts){
    opts = opts || {};
    var relief = opts.relief || 0;
    var pad = (opts.slabPad == null) ? C.DEFAULTS.slabPad : opts.slabPad;
    var b = C.basis(sunDir);
    var half = cascade.extent * 0.5;
    var texel = cascade.extent / cascade.mapSize;

    var dot = function(v, w){ return v.x * w.x + v.y * w.y + v.z * w.z; };
    var pr = dot(pivot, b.right), pu = dot(pivot, b.up), pf = dot(pivot, b.fwd);
    var sr = Math.round(pr / texel) * texel;
    var su = Math.round(pu / texel) * texel;

    var centre = {
      x: b.right.x * sr + b.up.x * su + b.fwd.x * pf,
      y: b.right.y * sr + b.up.y * su + b.fwd.y * pf,
      z: b.right.z * sr + b.up.z * su + b.fwd.z * pf
    };

    //THE LATERAL DEPTH TERM COVERS THE RECEIVERS, NOT THE CASTER (③g, 2026-07-14, the "cutoff").
    //A cascade is responsible for every receiver in its lateral box, and a shadow can only be
    //cast onto a receiver that is inside the depth slab. A ground receiver at the box's down-sun
    //EDGE (lateral offset `half`) sits at fwd-depth half·cotθ = half·sunHoriz/sunDir.y — because
    //the ground tilts through the light frustum, its depth runs AHEAD of its lateral coordinate
    //by 1/sinθ. The old term was half·sunHoriz (= half·cosθ, the projected width of the CASTER),
    //which is smaller by a factor sinθ, so at low sun the shadow ran past the far plane long
    //before the lateral box edge — and the receiver fell to the next cascade MID-shadow. There
    //is no depth cross-fade (csmFade is lateral), so that handoff is a hard seam straight across
    //the shadow: exactly Dante's "cutoff". Used to be masked by the old fat relief+pad slab;
    //③e's tight slab exposed it. cotθ is 0 at noon (slab stays tight — ③e contact precision is
    //preserved) and grows only as the sun lowers and shadows genuinely lengthen.
    //
    //THE FLOOR MATCHES THE RENDER GATE, and that is the whole subtlety (③g round 2). cotθ and
    //the cascade's LATERAL down-sun reach (half/sinθ) both scale as 1/sinθ, so they stay matched
    //at every sun angle — cascade 0 covers exactly the receivers it owns. A tighter floor (an
    //earlier cap) freezes the depth slab while the lateral box keeps stretching toward the
    //horizon, so the box out-reaches the slab and the mid-shadow seam comes back — which is
    //exactly the residual "still a couple near the horizon" a 0.08 (4.6°) cap left. The renderer
    //refuses to draw below sunDir.y = 0.02 (a sun on the horizon casts shadows the length of the
    //world), so flooring at 0.02 means the cap never binds for a sun that actually renders: the
    //slab tracks the box all the way down and there is no cutoff at any visible elevation. The
    //cost is depth precision in a ~1 km slab at grazing sun — but the light is nearly gone and
    //the shadow is a long dim streak, so ③e-style contact blockiness there is invisible.
    var sunHoriz = Math.sqrt(Math.max(0, 1 - sunDir.y * sunDir.y));
    var lift = sunHoriz / Math.max(sunDir.y, 0.02);   //cotθ; the floor only guards the singularity
    var halfDepth = half * lift + relief + pad;
    var dist = halfDepth + 100.0;   //pull the light camera back clear of the slab

    return {
      basis: b,
      centre: centre,
      //Camera sits UP-SUN of the centre (along +sunDir) and looks along fwd.
      position: {x: centre.x + sunDir.x * dist,
                 y: centre.y + sunDir.y * dist,
                 z: centre.z + sunDir.z * dist},
      near: dist - halfDepth,
      far: dist + halfDepth,
      halfExtent: half,
      texel: texel,
      //The snapped lattice coordinates: the amortization key. Same key = same cascade.
      key: {r: Math.round(pr / texel), u: Math.round(pu / texel)}
    };
  };

  //Has the sun moved far enough to invalidate a rendered cascade? A dot product, not an
  //angle difference — no atan, no wraparound, and it is exact at both poles.
  C.sunMoved = function(a, b, epsDeg){
    if(!a || !b) return true;
    var e = (epsDeg == null) ? C.DEFAULTS.sunEpsDeg : epsDeg;
    var d = a.x * b.x + a.y * b.y + a.z * b.z;
    return d < Math.cos(e * Math.PI / 180);
  };

  //Which stale cascades to render THIS frame. Two kinds of staleness, two policies (③d):
  //
  //  sun-stale — the sun turned. These must all render TOGETHER: the receiver cross-fades
  //  adjacent cascades, and if one holds shadows cast from the old sun while its neighbour
  //  holds the new one, the fade band mixes two disagreeing shadows and visibly tears for
  //  a frame or two on every re-render — during a slider drag, that is a constant shimmer.
  //
  //  key-stale only — the camera crossed that cascade's snapped texel. The mismatch is
  //  sub-texel and invisible, so these amortize round-robin, one per frame.
  //
  //`stale` is the stale cascade indices, `first` is "the map just went live" (render all,
  //or shadows fade in one cascade at a time), `cursor` is the caller's round-robin state.
  C.schedule = function(stale, anySunStale, first, cursor){
    if(!stale.length) return {todo: [], cursor: cursor};
    if(first || anySunStale) return {todo: stale.slice(), cursor: cursor};
    return {todo: [stale[cursor % stale.length]], cursor: cursor + 1};
  };

  ALand.core.csm = C;
})();

if(typeof module !== 'undefined' && module.exports) module.exports = ALand.core.csm;
