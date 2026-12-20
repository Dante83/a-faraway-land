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
    //MOMENT STORAGE: 'float' (RGBA32F, the default) or 'half' (RGBA16F). Half is half the
    //bandwidth of every fill, blur, mip and receiver fetch -- most of what a cascade render
    //costs -- and expC (below) is ALREADY at the half-float ceiling, so the moments fit. What
    //half gives up is mantissa (11 bits): finer depth steps alias into acne first. Off by
    //default until it has been looked at on the worlds that matter; csmTune() reports which.
    storage: 'float',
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
    //⚠⚠⚠ SEPARATE EXPONENTS (the textbook float32 42/5) WERE TRIED AND ARE MEASURABLY WORSE
    //HERE. Do not re-derive this from a paper; the paper assumes a different baseline.
    //
    //The usual argument is sound in the usual pipeline: E[exp(2c z)] must stay in range, so
    //float32 allows c up to ln(3.4e38)/2 = 44.36, and one constant serving both halves means
    //raising it tightens the positive bound while driving -exp(-2c z) under `minVariance`,
    //turning EVSM4 into EVSM2. All true. It is also beside the point here.
    //
    //a-land's footprints are not "occluder plus far-plane clear" — the prefill quad paints the
    //GROUND, so a typical blur footprint mixes a real occluder with a baseline that is DEEPER
    //than the receiver. M1 is a mean of exp(c z), so the deepest sample dominates it, and a
    //bigger c widens that domination exponentially. Measured (a 1.25 m caster, footprint
    //25/50/75/90% blocked; ideal 0.750 / 0.500 / 0.250 / 0.100):
    //
    //   14.2 deg   5/5   1.000  0.967  0.572  0.129
    //             42/5   1.000  0.991  0.656  0.190     <- worse in every cell
    //     45 deg   5/5   0.838  0.488  0.121  0.000
    //             42/5   0.901  0.590  0.180  0.000     <- worse in every cell
    //
    //...and the peter-pan onset at 14.2 deg went 2.14 m -> 3.91 m, 82% WORSE. This is the same
    //effect the fill's own comment records ("raising expC only widens the domination; that is
    //why expC 30 read as pixelated rather than softer") — it applies to the split too, because
    //the split raises the POSITIVE exponent, which is the one doing the dominating.
    //
    //⚠ THE REAL LEVER IS THE BASELINE DROP, not the warp. Same table, 5/5, varying drop+spread:
    //   0.01 m   0.900  0.548  0.155  0.000     <- near ideal
    //   0.05 m   1.000  0.967  0.572  0.129     <- what shipped
    //   0.20 m   1.000  1.000  0.999  0.811     <- gone
    //Every centimetre of drop costs centimetres of penumbra times cot(altitude). Spend effort
    //there. `lightBleed` 0.2 was also swept and is already well chosen (0.05 and 0.30 are both
    //worse at the deep end).
    expC: 5.0,
    //Floor on the variance. Zero variance (every texel in the blur footprint at the same
    //depth) makes Chebyshev degenerate into the binary comparison we came here to escape.
    minVariance: 1e-4,
    //Final linstep that crushes the residual VSM light bleed to black.
    lightBleed: 0.2,
    //Paint the prefill quad with the GROUND PLANE's depth instead of the far plane's, which is
    //what gives the shadow a penumbra at all — see C.groundFillZ for the measured response.
    //Only takes effect when the caller names a ground floor for the cascade (TerrainSunCSM's
    //{relief, floor} provider contract); without one there is no plane and the far-plane
    //constant stands. `ALand.debug.csmTune({groundFill: 0})` is the live A/B.
    groundFill: true,
    //THE FILL MAY NEVER INVENT A SHADOW — and left ungated it does, on the outer cascades.
    //
    //`fillMoments` writes the baseline as a DISTRIBUTION spanning +/- s around the plane, so
    //the baseline reaches `s` metres TOWARD THE LIGHT from where the plane sits. That is the
    //point: it is what stops an unsampled dip reading as a black patch. But `s` is the honest
    //uncertainty of a PLANE fitted to the footprint, and a plane is a poor model of 96 m of
    //rolling hills and a hopeless one of 1024 m. Measured on the island, at Dante's sun:
    //
    //  cascade      spread   plane sits below ground   peter-pan
    //  0 (16 m)      0.18 m           ~5 m              1.4 m
    //  1 (96 m)      5.92 m           6.3 m            45.7 m     <- reaches the receivers
    //  2 (1024 m)   39.04 m          30 m             301.6 m     <- reaches well past them
    //
    //With a 5.92 m spread sitting 6.3 m under the ground, the baseline's near edge is 0.4 m
    //below the receivers — so every receiver in that cascade reads partly occluded and the
    //whole 96 m footprint darkens. On screen: a hard-edged square of shade that follows the
    //camera, with cascade 0's smaller square cut out of it where the fill is still tight.
    //(Dante, 2026-08-28, and it was mine.)
    //
    //So gate it on its OWN COST. `peterPanM` — the distance down its length before a shadow's
    //edge appears — is already computed from the same numbers, and it is exactly what a fill
    //this loose is buying. Above this, decline: the far-plane baseline is the old behaviour,
    //which is a harder edge and not a wrong one.
    //⚠ THIS IS SUN-DEPENDENT AND THAT IS THE DESIGN. cot(altitude) is 0 at noon, so the fill
    //is enabled everywhere it is cheap and stands down only as the sun gets low enough for it
    //to cost real shadow — which is exactly when anyone would notice.
    maxFillPeterPanM: 2.0,
    //--- the ground baseline as THE TERRAIN ITSELF (TerrainSunCSM._renderTerrainCasters) ---
    //⚠ THIS SUPERSEDES BOTH BASELINES BELOW, and it is the answer to the question the fitted
    //plane and then the sampled grid were both approximations of: what is the ground doing
    //under this cascade? A plane could not describe 64 m of hills (d014868); a CPU grid of
    //getHeightAt could not describe what the VERTEX SHADER draws, because terrain.vert morphs
    //between three lods and displaces per material, so it disagreed by ~15 cm and had to be
    //pushed 0.15 m out of its own way, costing 1.4 m of a 4.9 m shadow (3882ffb).
    //
    //The drawn patch, rasterized with a caster twin of its own material, disagrees with the
    //drawn terrain by nothing at all: same vertex shader, same uniforms object, same
    //u_cameraPos, so the same morph and the same displacement. That removes the bias, the
    //shadowLostM it cost, and the camera-following square its extrapolation drew.
    //
    //⚠⚠ AND IT MAKES THE TERRAIN CAST ON ITSELF, which is a REAL behaviour change, not a
    //baseline detail: a ridge now shadows the valley floor inside every cascade that draws it.
    //Before this, the only terrain-on-terrain shadow was the horizon atlas at 4 m per cell
    //(HorizonShadow), plus whatever cascade 0's ground mesh did by accident inside its 16 m
    //box — which is why a ditch's shadow used to stop a few metres ahead of the player and
    //the cut-off walked with him.
    //⚠ AND IT TOOK THE "DARK SLOPES" WITH IT, which is worth recording because the symptom did
    //not look like a shadow bug and was very nearly chased into the lighting balance instead.
    //Back-slopes at a grazing sun read as flat black without being in anyone's shadow. The
    //cause was the CPU baseline's 0.15 m offset ALONG THE LIGHT: on a face turned away from
    //the sun that offset is nearly parallel to the surface, so it separates the baseline from
    //the ground by almost nothing in depth and the slope shadowed ITSELF. The drawn terrain
    //needs no offset at all — it is not an approximation of the surface, it is the surface —
    //so the whole failure mode goes away rather than being tuned around. (Dante confirmed it
    //on the island, 2026-09-01: "I'm not sure I see any dark black slopes left".)
    terrainCaster: true,
    //Cascades wider than this keep the far-plane baseline. 2048 covers all three, so terrain
    //shadows terrain out to the last cascade's kilometre rather than stopping at tree distance.
    //
    //⚠ CASCADE 2 WAS HELD OUT OF THE FIRST VERSION ON COST, AND THE COST DID NOT MATERIALIZE.
    //The worry was real and worth writing down: its texel is 12.5 cm, so its snapped key
    //changes ~9 times a second at walking pace, and its footprint at a low sun is kilometres of
    //ground at 33k triangles a patch. What makes it affordable is that the patch set it draws
    //is the set already being DRAWN — the quadtree has coarsened it long before a kilometre —
    //and the pass is vertex work into a tiny fragment shader, amortized one cascade a frame.
    //(Dante, 2026-09-01, walking the island at 2048: "seems to still run good".)
    //⚠ IT IS STILL THE FIRST THING TO BACK OFF if a weaker card ever struggles here, and the
    //way to do that is csmTune({terrainCasterMaxExtent: 128}) — cascades 0 and 1 alone still
    //carry the near ridge shadow and the whole penumbra out to ~48 m. Check sunShadowStats()
    //before and after; the far cascade is the only one whose cost is in question.
    terrainCasterMaxExtent: 2048,
    //Slope-scaled caster bias for the terrain twins, in TEXELS — null hands it back to
    //casterBias.k, which is what shipped in 19f5940 and is the wrong quantity.
    //
    //⚠⚠ IT IS NOT casterBias.k AND THE DIFFERENCE IS A FACTOR OF NEARLY TEN. Read the table
    //above casterBias: 0.6 is HALF A TEXEL plus 20%, and half a texel is the depth
    //QUANTIZATION — the stored depth is the nearest sample in its own texel. That is the right
    //bound when the caster and the receiver are different surfaces, or when a caster
    //self-shadows across a FOLD, because the two depths being compared come from the same texel.
    //
    //Terrain-on-terrain is not that comparison. The receiver's depth is tested against the
    //BLURRED moments of its own neighbourhood, and the kernel reaches `blurTexels` (4 taps of
    //reach plus a texel of slack — see blurWeights). Across those texels a sloped surface's
    //depth changes by reach x slope, and EVSM's negative moment (-exp(-cz)) is CONCAVE, so the
    //mean over that spread falls BELOW the fragment's own value — which reads as occluded. A
    //continuous heightfield therefore shadows itself everywhere it is not flat, and no amount
    //of re-rendering touches it: the caster and the receiver agree exactly and the blur is what
    //disagrees. The bias has to cover the KERNEL, not the texel.
    //
    //  blurTexels (4 reach + 1 slack)  5.0
    //  + casterBias.k (the quantization term, which still applies)   0.6
    //  = 5.6                            Dante measured 6 as clean at altitude, 2026-09-02
    //
    //⚠ CONSERVATIVE BY CONSTRUCTION at a low sun: C.blurStrides shrinks the per-axis stride to
    //hold the GROUND reach constant, so the kernel's reach in texels is <= 4 and this over-pays
    //rather than under-pays.
    //⚠ AND IT IS NOT FREE — see TerrainSunCSM's terrainStats.lostM. A caster pushed down-sun by
    //k*slope fails to shadow anything within that distance of its own surface, so a ridge's
    //shadow starts late. On level ground that is k * extent * cot(altitude) / mapSize metres:
    //9 cm in cascade 0, 52 cm in cascade 1, 2.8 m in cascade 2 at a 14 degree sun — i.e. it
    //lands where the shadow is coarse anyway, which is why it is affordable here and would not
    //be on a character.
    terrainCasterBias: 5.6,
    //⚠ FALSE, AND IT IS A FIX RATHER THAN A PREFERENCE. terrain.vert hangs a 1.5 m vertical
    //wall off every patch edge to plug hairline cracks between lods, and pins the wall's
    //SHADING to the edge above it so it is invisible in the lit image. A light camera sees it
    //anyway: it projects to a strip ~1.5*cos(altitude) wide in the map, sits BEHIND the edge
    //in depth, and wherever the ground falls away down-sun faster than the light descends it
    //beats the real terrain to the depth test and shadows a band 1.5/(tan(slope) -
    //tan(altitude)) metres wide along the boundary. Patch boundaries are rings around the
    //camera and grow with distance, so it reads as dark bands at mid distance — worst from a
    //high camera, where every drawn patch is huge. TerrainSunCSM zeroes the drop for the pass,
    //which collapses the ring onto the perimeter vertices it duplicates: degenerate triangles,
    //no wall and no crack. `true` puts the wall back, to see it.
    terrainCasterSkirts: false,
    //--- the ground baseline as GEOMETRY (TerrainSunCSM._groundMesh) ---------------------
    //⚠ THESE LIVE HERE BECAUSE THE CONSTRUCTOR ONLY COPIES KEYS IT FINDS IN DEFAULTS. A knob
    //added to the config and not to this object is silently ignored, which is a quiet way to
    //spend an afternoon.
    //Cascades wider than this keep the far-plane constant: 1024 m of box is 4 km of ground at
    //a low sun, and a grid dense enough to be a baseline there is not a grid, it is the terrain.
    groundMeshMaxExtent: 32,
    //Target grid spacing in metres, relaxed automatically until the grid fits the budget.
    //⚠⚠ MEASURED, AND IT IS A KNEE — DO NOT LOWER IT EXPECTING MORE. Bias needed against grid
    //spacing, on this island:
    //   1.00 m -> 0.30 (costs 2.76 m of shadow)     0.50 m -> 0.15 (costs 1.38 m)
    //   0.25 m -> STILL 0.15, for 4x the vertices
    //Below half a metre the grid stops being what disagrees with the drawn terrain; the morph
    //and sub-grid detail take over and no density reaches them. 0.5 m is the cheapest spacing
    //that reaches the floor. (Liam's whole shadow is 4.9 m, for scale.)
    groundMeshSpacingM: 0.5,
    groundMeshMaxVerts: 40000,
    //How far behind the ground the baseline sits, ALONG THE LIGHT (see _groundMesh: a vertical
    //drop would mean four times as much depth at dusk as at noon). It only has to beat the
    //grid's own sampling error, which is centimetres.
    //⚠ null = DERIVE IT FROM THE SPACING (0.30 m per metre of spacing — see _groundMesh). Set a
    //number only to measure; a hardcoded one silently stops tracking the grid it exists for.
    groundBiasM: null,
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
    //
    //⚠ THIS IS ALSO THE ONLY FREE LEVER ON THE CHARACTER "STATIC" (2026-08-29, Liam, round 17).
    //Once the acne was biased away what was left was a temporal fizz, and it is SUB-TEXEL PHASE
    //NOISE: a moving caster re-renders cascade 0 every frame (TerrainDirector.invalidateSun-
    //ShadowMaps), so his cloth rasterizes at a different sub-texel offset each frame and the
    //stored depth at a texel changes with it. Measured on 10 mm corrugated cloth at 30 mm pitch,
    //sun 14.4 deg, surface 20 deg to the light, with RANDOM phase steps (a walking character
    //covers several texels a frame, so consecutive frames are uncorrelated):
    //
    //                          per-frame jump   surface twitching >0.05   fold shadows
    //   shipped (0.35)              0.049              27.7%              —
    //   0.70  (= blur x2)           0.033              24.3%              unchanged
    //   1.00  (= blur x3)           0.045              49.3%              washing out
    //   texel halved                0.039              22.7%              unchanged
    //   casterBias k=2              0.032              13.3%              WASHED OUT
    //
    //So doubling the along-sun kernel is the best move that costs nothing, and THERE IS AN
    //OPTIMUM NEAR 2x — tripling it is worse than shipping, because a kernel that spans several
    //folds mixes depths the Chebyshev bound cannot separate. Do not simply crank it.
    //⚠ IT IS NOT FREE ON THE GROUND, and that is why this is not just raised here: the whole
    //point of the elevation correction is that at a low sun the kernel smears along the grass
    //and reads as peter-panning (rounds 10c-15). Raising the floor gives some of that back.
    //Watch csmTune().groundMesh[].shadowLostM while A/B-ing it.
    //
    //RULED OUT BY MEASUREMENT, do not re-try: the unsnapped depth origin (C.fit's `pf`, which
    //now re-evaluates every frame — a 2 cm camera move moves the read by 0.0008); the slab
    //breathing with local relief (20% of slab depth = 0.0007 per frame); and RECEIVER NORMAL
    //OFFSET, which is worse at every magnitude (0.5-1 texel: 34-55% twitching). Normal offset
    //fails here for a structural reason worth keeping: at a 20 degree grazing angle the offset
    //needed to clear depth quantization is comparable to the CLOTH'S OWN FEATURE SIZE, so it
    //reads the shadow off a neighbouring fold instead of stabilizing this one.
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
    //How often, in ms, the cascades are re-rendered so WIND-BENT casters' shadows keep swaying.
    //A cascade is otherwise a still picture: it re-renders when the sun turns, an object changes
    //or the camera drifts, and the caster shader's wind is a function of TIME, which is none of
    //those. Without this a palm's shadow holds one sway pose until the camera moves far enough
    //to re-render, which reads as shadows that only move while you do. Only fires while a caster
    //is actually wind-enabled (u_alandWindOn and the plant flag), so a windless world pays
    //nothing. The per-cascade rate limit in render() (OBJECT_REFRESH_FRAMES) still applies on
    //top. 0 turns it off.
    windRefreshMs: 100,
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
    //--- THE CASTER'S OWN DEPTH BIAS (2026-08-28, Liam's self-shadow) ----------------------
    //THE ONLY BIAS IN THIS SYSTEM, AND IT EXISTS BECAUSE A CASTER CAN BE ITS OWN RECEIVER.
    //
    //A shadow map texel stores ONE depth for a whole texel's footprint, and the rasterizer
    //writes the fragment that won the depth test — so on a surface TILTED in light space the
    //stored value is up to half a texel of slope NEARER THE LIGHT than the receiver reading it
    //back. Every point on that surface then reads "something is in front of me": the surface
    //shadows itself. Measured on a FLAT cloth panel with nothing casting on it at all, the
    //shadow it reads (1.000 = correctly lit):
    //
    //    surface angle to the light   10deg   20deg   30deg   45deg   60deg
    //    no bias (what shipped)       0.409   0.783   0.905   0.967   0.989
    //
    //⚠ WHY THIS NEVER SHOWED UP BEFORE: every other shadow in an a-land scene is object-onto-
    //GROUND — two different surfaces, and the ground baseline carries its own offset
    //(GROUND_BIAS_PER_M, a different quantity for a different reason). A CHARACTER is the first
    //caster that is also its own receiver, so it is the first thing the missing bias reaches.
    //⚠ AND IT IS WHY EVERY KNOB TRIED ON IT DID NOTHING — expC, lightBleed, the fill, the mesh,
    //the slab. None of them is a bias. Do not go back around that loop.
    //
    //`k` is in TEXELS OF DEPTH SLOPE: the caster adds k * (depth change per texel) to its own
    //depth. Slope-scaled, so it is ~0 for a face square to the sun and only acts where the acne
    //is. Measured worst-case acne over 9 sun elevations x 13 surface angles, against what the
    //bias COSTS a real cloth fold (shadow core, 0 = solid black, 1 = erased):
    //
    //      k     worst acne      5 mm fold   10 mm fold   20 mm fold
    //    0.00      0.313           0.691       0.320        0.133
    //    0.40      0.944           0.867       0.464        0.184
    //    0.50      1.000  <- gone  0.904       0.504        0.198
    //    0.60      1.000           0.936       0.546        0.213   <- shipped, 20% margin
    //    1.00      1.000           1.000       0.723        0.277   <- erases 5 mm detail
    //
    //⚠ 0.50 IS THE MEASURED THRESHOLD AND THE COST IS REAL ABOVE IT — do NOT "add margin" by
    //doubling it. At k=1 a 5 mm fold is gone entirely and a 10 mm one is more than half erased.
    //0.6 is the threshold plus 20%. Half a texel is also the value theory predicts (the stored
    //depth is the nearest sample in the texel), which is why the knee is so sharp.
    //⚠ The 5 mm fold is already 0.691 at k=0 — that one is eaten by the BLUR REACH, not the
    //bias. See blurWeights above; raising the bias is not what lost it.
    casterBias: {
      k: 0.6,
      //Ceiling on the per-texel slope, in the same units. `side: DoubleSide` on thin cloth means
      //a derivative taken across a SILHOUETTE spans two surfaces and reports a slope that is not
      //a slope; unclamped, that punches a bias-shaped hole through the caster's own edge.
      slopeClamp: 0.01,
      //Flat term, for a face square to the light where the slope term vanishes. Float32 depth
      //over these slabs has precision to spare, so this is 0 until something says otherwise.
      constant: 0.0
    },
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
    //the honest fix is a FOURTH cascade rather than widening these again. That used to mean
    //editing both receivers, which hardcoded u_csmMap0..2; now they read ONE sampler2DArray
    //and a fourth cascade is a fourth layer, so it is a count here and nothing in the GLSL.
    //⚠⚠ ALL THREE ARE THE SAME SIZE, AND THAT IS NOW LOAD-BEARING. The three cascades are
    //layers of ONE sampler2DArray (see TerrainSunCSM), which is how three texture units
    //became one — and an array texture has a single width and height for every layer. Give
    //these different mapSizes and the array cannot be built.
    //
    //⚠ THE FAR CASCADE WAS 8192 (12.5 cm/texel) AND IS NOW 4096 (25 cm). That was a tuned
    //number: a-land's casters are POTS AND TREES, and a caster thinner than the blur reach
    //loses its shadow entirely, so the far cascade was sized to keep a 1 m rock's shadow
    //attached out to 1 km (③f). Halving it doubles the smallest far caster that survives.
    //Dante took that trade knowingly (2026-09-20) to buy the texture units; it is the one
    //number in this file to put back first if distant shadows start dropping out.
    cascades: [
      {extent: 16.0,   mapSize: 4096},   //0.39 cm/texel — 2.0 cm blur reach: grass, fingers
      {extent: 96.0,   mapSize: 4096},   //2.34 cm/texel — trees, walls, mid distance
      {extent: 1024.0, mapSize: 4096}    //25.0 cm/texel — distant rocks/buildings, to 1 km
    ],

    //--- the HERO cascade: one character's own self-shadow (2026-08-29, round 17) --------
    //A cascade that belongs to ONE character instead of to the camera, holding only his own
    //meshes and read only by his own material. Off unless a hero is registered.
    //
    //⚠⚠ THE POINT IS THE SNAP, NOT THE RESOLUTION, and getting that backwards wastes the
    //whole cascade. Cascade 0 snaps its texel grid to a WORLD lattice, which is right when the
    //contents are static and the camera moves. A character is the other case: he moves and his
    //cloth is the content, so a world lattice means his sub-texel phase changes every frame,
    //his cloth re-quantizes, and the self-shadow fizzes like static. Measured on 10 mm
    //corrugated cloth, sun 14.4 deg, surface 20 deg, as the fraction of the surface changing
    //by more than 0.05 a frame:
    //
    //   cascade 0 as shipped (grid on the world, he walks)      26.2%
    //   + a tighter depth slab                                  40.5%   <- WORSE
    //   + a 4x finer texel                                       9.6%
    //   + the grid snapped to HIM, nothing else changed           0.0%
    //
    //So `C.fitHero` deliberately does NOT snap: the box is centred exactly on his anchor, the
    //grid rides with him, and translation stops changing his phase at all. What is left is his
    //cloth deforming RELATIVE TO HIS ROOT, which no snap can remove — about 12% at this
    //mapSize for a 1 mm/frame deformation, against today's 26%.
    //
    //⚠ AND THAT IS WHY `extent` IS QUANTIZED OFF A DECLARED HEIGHT, not measured from a live
    //bounding box. An extent that breathes with his animation changes `texel`, which rescales
    //the grid, which changes the phase — reintroducing exactly the artifact this exists to
    //remove, in a form that would look like the fix simply not working.
    //
    //⚠ ROTATION IS NOT COVERED. The box is axis-aligned to the LIGHT basis, so a character
    //turning on the spot does re-quantize. Real motion, much rarer than walking, and the
    //alternative (rolling the box about the sun axis) does not track a yaw in general.
    hero: {
      mapSize: 2048,        //0.098 cm/texel over a 2 m box — 4x finer than cascade 0, 64 MB
      fitScale: 1.35,       //box width as a multiple of his height: arms out, cloth swinging
      pad: 0.15,            //metres of margin beyond that, so the blur kernel is never clipped
      extentStep: 0.25,     //extent is quantized to this, so it cannot breathe (see above)
      minExtent: 1.0,
      maxExtent: 8.0,
      slabPad: 0.25,        //metres beyond the box depth; the slab holds only HIM, ~2.5 m
      //How far his cascade comparison depth is pushed toward the light, as a fraction of his
      //height, so that he stops shadowing HIMSELF in the ordinary cascades — where he still has
      //to be a caster, because that is where his shadow on the ground comes from. See the long
      //note in ObjectMaterial's alandCsmCascades. Half his height (0.63 m for a 1.25 m
      //character) is well past his own thickness along the light at any sun angle, and the cost
      //is that an occluder he is practically touching stops shadowing him.
      selfBiasScale: 0.5
    },

    //--- MOVER TILES: one small map per moving object (2026-12-19) -----------------------
    //The cascades are affordable because they are idle. An object that never stops moving (a
    //boat on the swell, an animated animal) either keeps a 4096² cascade re-rendering for ever
    //or is drawn at this frame's pose against an older one — and then wears its own old shadow.
    //So movers are not IN the cascades: each gets a tile holding nothing but itself, redrawn
    //every frame. See C.pickMoverClasses for who gets one.
    movers: {
      tiles: 8,             //⚠ the receivers declare arrays of this size; change both
      mapSize: 1024,
      rangeM: 64,           //camera to the mover's SURFACE, so a big ship counts from its hull
      rangeFade: 0.15,      //the last 15% of the range dissolves the shadow
      fadeS: 0.4,           //a class dropped or admitted fades over this long
      holdS: 1.0,           //a dropped class must fit for this long before it returns
      fitScale: 1.1,        //box half-width over the cull sphere: an animated limb outside it
      pad: 0.1,             //metres, so the blur kernel is never clipped
      extentStep: 0.25
    }
  };

  //--- the caster's depth bias (caster side, BEFORE the warp) ---------------------------
  //THE GLSL IN TerrainSunCSM's CASTER_FRAG TRANSCRIBES THIS. Keep them identical; the Node
  //suite is the only thing that can check the arithmetic, because the shader half runs on a
  //surface no test can see.
  //
  //`slope` is the depth change across one texel of the shadow map — dFdx/dFdy of gl_FragCoord.z
  //in the shader, which is already per-texel because the shadow map IS the raster grid. See
  //DEFAULTS.casterBias for the measured table and for why 0.6 rather than 1.0.
  //
  //Clamped to [0,1] at the end: a caster pushed past the far plane would wrap to a NEAR depth
  //and shadow the whole cascade, which is a far louder failure than the acne this fixes.
  C.casterBias = function(z, slope, cfg){
    var b = (cfg == null) ? C.DEFAULTS.casterBias : cfg;
    var s = Math.abs(slope);
    if(!(s >= 0)) s = 0;                       //NaN slope (a degenerate triangle) biases by 0
    if(s > b.slopeClamp) s = b.slopeClamp;
    var out = z + b.k * s + b.constant;
    return out < 0 ? 0 : (out > 1 ? 1 : out);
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
  //
  //⚠⚠ IT IS ALSO THE BLOCKER-SEARCH RADIUS, and the two are one number on purpose. Both
  //receivers estimate the blocker from `textureLod(map, uv, u_csmSoften.y)` — the widest
  //shadow this pipeline will draw is exactly the widest region that can hold an occluder
  //worth finding, so naming it twice would only let the pair drift. csmTune({maxMip: 0})
  //turns the search AND the softening off together, which is what makes the A/B honest.
  //
  //6, not 5: cascade 0's base blur reaches 2 cm, and 2^6 x that is 1.28 m — enough to cover
  //the 93 cm penumbra a 100 m occluder-receiver gap actually casts (gap x SUN_ANGULAR). At 5
  //the cap bit before the physics did, so the widest real penumbras were clipped SHARP.
  C.MAX_PENUMBRA_MIP = 6.0;

  //The mip the blocker search reads, given the softening cap. One line, so the coupling above
  //is something a test can pin rather than a comment anyone can quietly break.
  C.blockerSearchMip = function(maxMip){
    return (maxMip == null) ? C.MAX_PENUMBRA_MIP : maxMip;
  };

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

    //THE LATTICE IS MEASURED FROM opts.origin (default the world origin), and on a big world
    //that matters more than anything else in this function. The key is the pivot projected on
    //the light's basis; while the sun turns, that projection slides by |pivot - origin| times
    //the angle. From the world origin, with the camera 2.9 km out on a 4 km map, a sun running
    //at 8x slid cascade 0's key by dozens of texels a frame and cascade 2's by two -- so the
    //cascades were key-stale every frame on a still camera and the round-robin never idled
    //(half the frame at 4K, measured). The caller anchors the origin at the camera and moves it
    //only when every cascade is re-rendering anyway (SunCSM.render), so the lattice is exactly
    //as stationary as before and the sun's own motion is left to sunMoved, where it belongs.
    var o = opts.origin || {x: 0, y: 0, z: 0};
    var dot = function(v, w){ return v.x * w.x + v.y * w.y + v.z * w.z; };
    var rel = {x: pivot.x - o.x, y: pivot.y - o.y, z: pivot.z - o.z};
    var pr = dot(rel, b.right), pu = dot(rel, b.up), pf = dot(rel, b.fwd);
    var sr = Math.round(pr / texel) * texel;
    var su = Math.round(pu / texel) * texel;

    var centre = {
      x: o.x + b.right.x * sr + b.up.x * su + b.fwd.x * pf,
      y: o.y + b.right.y * sr + b.up.y * su + b.fwd.y * pf,
      z: o.z + b.right.z * sr + b.up.z * su + b.fwd.z * pf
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
      //Carried through, not used here: the plane the prefill quad paints as its "nothing is
      //here" baseline (C.groundFillZ). A number is a horizontal plane at that y; an object
      //{y0, dydx, dydz} is a tilted one. null keeps the far-plane baseline.
      groundPlane: (opts.groundPlane == null) ? null : opts.groundPlane,
      //The snapped lattice coordinates: the amortization key. Same key = same cascade.
      key: {r: Math.round(pr / texel), u: Math.round(pu / texel)}
    };
  };

  //Fit the hero cascade to one character. `anchor` is a STABLE world point that moves with
  //him (his root, not his animated bounding-box centre — a centre that wanders with his arms
  //would drag the grid with it and put the phase noise straight back). `heightM` is his
  //declared height, the same number `userData._alandCasterHeight` carries.
  //
  //⚠ NOTHING IS SNAPPED HERE, and that is the entire design — see DEFAULTS.hero. The centre is
  //his anchor exactly, so the texel grid is rigidly attached to him and walking does not change
  //his sub-texel phase. Do not "fix" this by adding the Math.round that C.fit has.
  C.fitHero = function(anchor, heightM, sunDir, cfg){
    var h = cfg || C.DEFAULTS.hero;
    var b = C.basis(sunDir);
    var want = Math.max(h.minExtent, (heightM > 0 ? heightM : 1.0) * h.fitScale + h.pad * 2);
    //Quantized, and quantized UP: a stable texel is worth more than a tight fit.
    var extent = Math.min(h.maxExtent, Math.ceil(want / h.extentStep) * h.extentStep);
    var texel = extent / h.mapSize;
    //The slab holds only him, so it is metres rather than the 72 m cascade 0 needs to reach
    //its far-edge ground receivers. ⚠ A tight slab is NOT what fixes the static (it measured
    //worse on its own) — it is here because a cascade holding one character has no reason to
    //be deeper, and the depth precision helps his contact shadows.
    var halfDepth = extent * 0.5 + h.slabPad;
    var dist = halfDepth + 10.0;
    return {
      basis: b,
      centre: {x: anchor.x, y: anchor.y, z: anchor.z},
      position: {x: anchor.x + sunDir.x * dist,
                 y: anchor.y + sunDir.y * dist,
                 z: anchor.z + sunDir.z * dist},
      near: dist - halfDepth,
      far: dist + halfDepth,
      halfExtent: extent * 0.5,
      extent: extent,
      texel: texel
    };
  };

  //--- mover tiles ------------------------------------------------------------------------
  //WHO GETS A TILE: WHOLE CLASSES, ALL OR NOTHING. Half a herd with shadows reads as a bug, so
  //when the movers in range outnumber the tiles whole classes are dropped, in this order:
  //wind-blown plants first (the cascades still hold them), then floating objects, and animated
  //objects last. It is strict: a class is only served when every class before it here is too.
  C.MOVER_CLASSES = ['anim', 'float', 'wind'];

  //`counts` {anim, float, wind} in range; `state` is kept by the caller between frames; `now`
  //in seconds. Returns state: {<class>: {on, weight}}. `weight` is the fade; wind has none,
  //because a plant without a tile is in the cascades and a fade would leave it in neither.
  C.pickMoverClasses = function(counts, state, now, cfg){
    var m = cfg || C.DEFAULTS.movers, first = !state;
    var st = state || {t: now};
    var dt = Math.max(0, Math.min(0.25, now - st.t));
    st.t = now;
    var total = 0, open = true;
    for(var i = 0; i < C.MOVER_CLASSES.length; i++){
      var k = C.MOVER_CLASSES[i];
      var c = st[k] || (st[k] = {on: false, weight: 0, missAt: -Infinity});
      total += counts[k] || 0;
      var fits = open && total <= m.tiles;
      open = fits;
      if(!fits) c.missAt = now;
      //Off at once, back only after it has fitted for a while: a mover pacing the edge of the
      //range must not blink the whole class.
      c.on = fits && (c.on || first || now - c.missAt >= m.holdS);
      if(k === 'wind' || first) c.weight = c.on ? 1 : 0;
      else c.weight = c.on ? Math.min(1, c.weight + dt / m.fadeS) : Math.max(0, c.weight - dt / m.fadeS);
    }
    return st;
  };

  //How strongly a mover's shadow shows at `dist` metres: 1 inside, 0 at the range.
  C.moverStrength = function(dist, cfg){
    var m = cfg || C.DEFAULTS.movers;
    var s = (m.rangeM - dist) / (m.rangeM * m.rangeFade);
    return s < 0 ? 0 : (s > 1 ? 1 : s);
  };

  //One mover's box. Centred on it and NOT snapped, for the reason fitHero gives: the grid rides
  //with the object, so moving does not change its sub-texel phase.
  C.fitMover = function(radius, cfg){
    var m = cfg || C.DEFAULTS.movers;
    var r = radius > 0 ? radius : 0.5;
    var extent = Math.ceil((2 * (r * m.fitScale + m.pad)) / m.extentStep) * m.extentStep;
    return {extent: extent, half: extent * 0.5, slab: extent, texel: extent / m.mapSize};
  };

  //--- what a cascade covers ON THE GROUND ----------------------------------------------
  //⚠⚠ `extent` IS MEASURED PERPENDICULAR TO THE LIGHT, AND THE GROUND IS NOT. A cascade is an
  //`extent` x `extent` box in the light's own (right, up) plane; the patch of ground under it
  //is `extent` wide ACROSS the sun and `extent / sin(altitude)` long ALONG it. At 14.4 degrees
  //that is 16 m x 64 m for the near cascade — four times longer than it is wide, running down
  //the sun's azimuth.
  //
  //Getting this wrong is not a rounding error. A plane fitted to a grid sized from `extent`
  //(20 m) and then painted across the footprint (64 m) is extrapolated 3.2x past its own
  //samples, which put the shadow baseline ABOVE the terrain and shadowed a whole hillside.
  //It is also why the near cascade covers only +/-8 m either side of the camera at dusk while
  //reaching 32 m up-sun and down-sun of it.
  //
  //`right` is horizontal by construction (basis() builds it as worldUp x fwd), so the ALONG
  //axis is the horizontal part of `up`; where that degenerates — a sun directly overhead —
  //fwd's horizontal part stands in, and the two half-lengths are equal anyway.
  C.groundFootprint = function(extent, basis, sunY){
    var ax = basis.up.x, az = basis.up.z, al = Math.sqrt(ax * ax + az * az);
    if(al < 1e-6){
      ax = basis.fwd.x; az = basis.fwd.z;
      al = Math.sqrt(ax * ax + az * az) || 1;
      ax = 1; az = 0; al = 1;
    }
    var sinA = Math.max(Math.abs(sunY), 0.02);
    return {
      rx: basis.right.x, rz: basis.right.z, halfR: extent * 0.5,
      ax: ax / al, az: az / al, halfA: extent * 0.5 / sinA,
      stretch: 1 / sinA
    };
  };

  //--- does a cascade's ground footprint touch an axis-aligned world rect? ---------------
  //The cull for the terrain caster pass. A CDLOD patch mesh is frustumCulled = false — its
  //geometry is a flat unit grid displaced in terrain.vert, so its bounding sphere describes a
  //surface that does not exist and three's own culling would drop the wrong patches. So the
  //footprint test IS the cull, and without it every patch in the world rasterizes into every
  //cascade.
  //
  //Separating-axis on four axes: the footprint's own two (it is an oriented box, `halfR`
  //across the sun by `halfA` along it) and the world's two. Both shapes are boxes, so each
  //projection is a centre plus a radius and no corner enumeration is needed. Conservative by
  //construction — it can only ever answer "maybe" too often, which costs a patch draw, never
  //a missing shadow.
  C.footprintHitsRect = function(fp, cx, cz, minX, minZ, maxX, maxZ){
    if(!fp) return false;
    var bx = (minX + maxX) * 0.5, bz = (minZ + maxZ) * 0.5;
    var hx = (maxX - minX) * 0.5, hz = (maxZ - minZ) * 0.5;
    var dx = bx - cx, dz = bz - cz;
    var axes = [fp.rx, fp.rz, fp.ax, fp.az, 1, 0, 0, 1];
    for(var i = 0; i < axes.length; i += 2){
      var nx = axes[i], nz = axes[i + 1];
      var dist = Math.abs(dx * nx + dz * nz);
      var rFp = fp.halfR * Math.abs(fp.rx * nx + fp.rz * nz) +
                fp.halfA * Math.abs(fp.ax * nx + fp.az * nz);
      var rBox = hx * Math.abs(nx) + hz * Math.abs(nz);
      if(dist > rFp + rBox) return false;      //a gap on this axis: they cannot touch
    }
    return true;
  };

  //--- the "nothing is here" baseline --------------------------------------------------
  //WHAT THE FILL IS FOR, and it is not cosmetic: it is the whole penumbra.
  //
  //A blurred texel's M1 is the mean of exp(c*z) over the kernel footprint, and the receiver
  //test is `d <= M1 -> fully lit`. Paint the empty parts of the map at the FAR PLANE and that
  //mean is dominated by exp(c*1) = 148 at c = 5, while a real occluder in front of a receiver
  //at z ~ 0.5 sits near exp(2.4) ~ 11. One unblocked texel then outweighs thirty blocked ones,
  //so the fragment reports FULLY LIT until ~90% of its footprint is covered and the shadow edge
  //is a CLIFF with no soft band to filter (measured, 2026-08-26: 25/50/75/90% blocked read
  //1.000 / 1.000 / 0.985 / 0.620 where the ideal is 0.750 / 0.500 / 0.250 / 0.100). Every
  //symptom this chased for nine rounds — "ringing between a hard core and the edge", blocky
  //patches, shimmer on movement — is that cliff landing at different footprint fractions on
  //neighbouring fragments. Raising expC only widens the domination; that is why expC 30 read as
  //"pixelated" rather than softer.
  //
  //THE FIX IS TO MOVE THE BASELINE TO THE GROUND, not to filter harder. Fill the empty parts
  //with the depth of a plane sitting just UNDER the terrain this cascade covers, and an
  //unblocked texel holds a depth near the receiver's own — which is what an ordinary shadow map
  //gets for free by rasterizing its receivers, and what a-land cannot do that way because the
  //terrain deliberately never casts (its sun shadow is HorizonShadow's closed-form lookup, and
  //the two must stay DISJOINT so they can multiply). Same footprint, sun 26 degrees:
  //1.000 / 0.975 / 0.556 / 0.111.
  //
  //⚠ THE PLANE MUST SIT BEHIND EVERY RECEIVER IN THE FOOTPRINT. A receiver BELOW it reads
  //M1 < d, i.e. shadowed, out of nothing. The caller owns that floor (the director takes the
  //minimum of the grid it already samples for `relief`, less a metre).
  //
  //WHY THIS IS TWO UNIFORMS AND NOT A TERRAIN RENDER, which is the whole reason it is cheap:
  //C.basis builds right = worldUp x fwd, so **right.y is exactly 0**. The plane's height
  //therefore does not vary with the horizontal image axis at all, and its depth is an EXACT
  //LINEAR RAMP in the vertical one — two endpoint values and a mix() in the fill quad, with no
  //geometry, no LOD, no morph and no second caster model.
  //
  //⚠⚠ AND IT IS A DISTRIBUTION, NOT A SURFACE — `spreadM`, and the reason is a failure this
  //would otherwise ship. The caller's plane comes from a GRID of height samples, and a grid
  //steps over things: a carved roadbed, a stream channel, a ditch between two samples. A
  //receiver that ends up BELOW an exact plane is, to the receiver, indistinguishable from one
  //standing behind a wall — the whole footprint disagrees with it, the variance floors at
  //`minVariance`, and it reads FULLY BLACK. So the baseline says what the caller actually
  //knows — "the ground here is within +/- spreadM of this plane" — by writing the moments of a
  //two-point distribution at z +/- s (C.fillMoments). A dip inside that budget then darkens
  //gradually instead of snapping:
  //
  //    receiver dropped below the plane:   0.1 m   0.25 m   0.5 m   1 m    2 m
  //    spread 0 (an exact plane)            1.00    1.00     0.00   0.00   0.00
  //    spread 1 m                           1.00    0.98     0.85   0.51   0.00
  //
  //⚠⚠⚠ AND NOW THE PRICE OF BOTH, WHICH IS THE WHOLE REASON THIS TAKES A TILTED PLANE
  //(2026-08-26 round 10c, Dante: "he peter pans no matter what"). **The baseline IS a virtual
  //ground, so however far it sits under the real one is a shadow that starts that much late.**
  //A caster point L metres down its own shadow is L/cos(altitude) deep, and the baseline is
  //(drop + spread)/sin(altitude) deep, so the shadow's EDGE only appears once
  //
  //      L  >  (drop + spread) * cot(altitude)
  //
  //— and cot blows up exactly when Dante was looking. Measured at a 14.2 degree sun, the value
  //at the silhouette edge L metres down a 1.25 m boy's 4.9 m shadow:
  //
  //      L =                    0.25   0.5    1.0    2.0    4.0
  //      drop+spread 0.75 m     1.000  1.000  0.999  0.952  0.697   <- 3 m of shadow missing
  //      drop+spread 0.10 m     0.990  0.836  0.639  0.513  0.429
  //
  //⚠ **AND THE DEPTH SLAB IS NOT THE LEVER HERE** — the same table with the slab cut from 129 m
  //to 74 m reads 1.000 / 1.000 / 0.995 / 0.875 / 0.647. Barely moves. Do not go tuning the pad
  //for this symptom.
  //
  //So the plane has to HUG the ground rather than clear it. A plane through the footprint's
  //MINIMUM necessarily sits the whole downward relief below the terrain; a LEAST-SQUARES plane
  //has no mean offset at all, and only its residual has to be cleared. That is why the caller
  //hands over {y0, dydx, dydz} and not a floor. A number is still accepted and means a
  //horizontal plane, which is what the closed form below reduces to.
  //
  //WHY A PLANE IS STILL ONLY THREE NUMBERS. The light camera is orthographic, so the rays are
  //parallel and the intersection of a parallel ray family with a plane is an AFFINE map of the
  //image coordinates: exact, for any tilt, at any sun angle. No geometry, no LOD, no morph, no
  //second caster model.
  //
  //Returns {zc, zu, zv, s}: the slab-normalized depth at the centre of the map, its gradient per
  //unit of each image axis, and the spread in the same units — or null when the geometry
  //degenerates and the caller should keep the far-plane baseline.
  C.groundFillZ = function(fit, plane, spreadM){
    if(!fit || plane == null) return null;
    var y0, bx, bz;
    if(typeof plane === 'number'){ y0 = plane; bx = 0; bz = 0; }
    else { y0 = plane.y0; bx = plane.dydx || 0; bz = plane.dydz || 0; }
    if(!isFinite(y0) || !isFinite(bx) || !isFinite(bz)) return null;
    var b = fit.basis, span = fit.far - fit.near, h = fit.halfExtent;
    if(!(span > 0)) return null;

    //The plane y = y0 + bx*x + bz*z as a normal: n.P = y0, with n = (-bx, 1, -bz).
    var nx = -bx, ny = 1, nz = -bz;
    var dot = function(v){ return nx * v.x + ny * v.y + nz * v.z; };
    var nf = dot(b.fwd);
    //Only ~0 when the sun lies IN the plane (a horizon sun over flat ground, or a cliff face
    //edge-on). The renderer already refuses to draw below sunDir.y 0.02; this guards the rest.
    if(!(Math.abs(nf) > 1e-3)) return null;

    //⚠ THE IMAGE +X AXIS IS -basis.right, NOT +basis.right. three's lookAt builds the camera's
    //X as worldUp x (eye - target) = worldUp x (-fwd), and C.basis defines right as
    //worldUp x fwd — the opposite sign. It never mattered while the fill was a horizontal plane
    //(right.y is 0, so the horizontal axis dropped out entirely); with a tilt it decides which
    //way the plane leans, and getting it wrong tilts the baseline INTO the hill.
    var ax = {x: -b.right.x, y: -b.right.y, z: -b.right.z};
    var nO = nx * fit.position.x + ny * fit.position.y + nz * fit.position.z;
    //t = (y0 - n.O - u*(n.ax) - v*(n.up)) / (n.fwd), affine in the image offsets u, v.
    var t0 = (y0 - nO) / nf;
    var tu = -dot(ax) / nf, tv = -dot(b.up) / nf;
    var toZ = function(t){ return (t - fit.near) / span; };

    //METRES OF HEIGHT ARE NOT METRES OF DEPTH: a vertical offset is seen by a camera looking
    //along the sun as offset/sin(altitude), the same 1/sin that stretches the blur onto the
    //ground (C.groundStretch) and that makes a caster's own height its depth gap. |fwd.y| IS
    //sin(altitude). Capped so the two-point warp stays in a sane range — past half a slab the
    //baseline has no shape left to lose anyway.
    var sN = 0;
    if(spreadM > 0) sN = Math.min(0.5, (spreadM / Math.max(Math.abs(b.fwd.y), 1e-3)) / span);

    return {zc: toZ(t0),
            //per unit of image coordinate, i.e. across the FULL width/height of the map
            zu: (tu * 2 * h) / span,
            zv: (tv * 2 * h) / span,
            s: sN};
  };

  //The moments of that spread baseline: a two-point distribution at z +/- s under both warps.
  //Closed form, if you want to check it: E[exp(c(z+/-s))] = exp(cz)*cosh(cs) and
  //E[exp(2c(z+/-s))] = exp(2cz)*cosh(2cs). Written as the mean of the two points rather than
  //with cosh because FILL_FRAG compiles as GLSL ES 1.00, which has no cosh, and the two halves
  //have to be the same expression for sun-csm.test.js to hold them together.
  //s = 0 reduces to C.moments(z) exactly.
  C.fillMoments = function(z, s, expC){
    var c = (expC == null) ? C.DEFAULTS.expC : expC;
    if(!(s > 0)) return C.moments(z, c);
    var pa = Math.exp(c * (z + s)), pb = Math.exp(c * (z - s));
    var na = -Math.exp(-c * (z + s)), nb = -Math.exp(-c * (z - s));
    return [0.5 * (pa + pb), 0.5 * (pa * pa + pb * pb),
            0.5 * (na + nb), 0.5 * (na * na + nb * nb)];
  };

  //--- fitting the ground the baseline stands in for -------------------------------------
  //A least-squares plane through an n x n grid of heights, `spacing` metres apart, centred on
  //(0,0) in its own coordinates — the caller shifts the intercept back to world x/z.
  //
  //WHY LEAST SQUARES AND NOT THE MINIMUM. The baseline is a virtual ground, so however far it
  //sits under the real one is shadow that never gets drawn (see groundFillZ). A plane through
  //the footprint's minimum carries the whole downward relief as that drop — 2 m on a gentle
  //slope, which at a 14 degree sun is most of a character's shadow. A fitted plane has no mean
  //offset at all, so only its residual has to be cleared.
  //
  //⚠⚠ NON-FINITE SAMPLES ARE SKIPPED, AND THE CALLER MUST SEND THEM. This is the whole reason
  //the function takes a grid rather than a sampler: a height source that answers 0 for ground it
  //has not streamed yet hands over a finite, plausible number, and on a world sitting at y = 30
  //two unloaded columns tilt the fit by -1.18 and put the plane SEVEN METRES ABOVE the real
  //ground — which blacks out the entire cascade. With those samples marked non-finite the same
  //grid fits to within a centimetre. `finite` is reported so the caller can decline outright
  //when too little of the grid answered.
  //
  //⚠ THE TILT IS CLAMPED, and `below`/`above` are measured against the CLAMPED plane, not the
  //raw fit — a cliff inside the footprint fits something near-vertical, which is nonsense as a
  //ground baseline and is the case groundFillZ has to reject for being edge-on to the sun.
  C.fitPlane = function(grid, n, spacing, maxTilt){
    var i, j, v, dx, dz, my = 0, finite = 0;
    for(i = 0; i < n * n; i++){ v = grid[i]; if(isFinite(v)){ my += v; finite++; } }
    if(!finite) return null;
    my /= finite;
    var sxx = 0, szz = 0, sxy = 0, szy = 0;
    for(i = 0; i < n; i++){
      for(j = 0; j < n; j++){
        v = grid[i * n + j];
        if(!isFinite(v)) continue;
        dx = (i - (n - 1) / 2) * spacing; dz = (j - (n - 1) / 2) * spacing;
        //Centred and axis-aligned, so the normal equations decouple into two independent sums.
        sxx += dx * dx; szz += dz * dz; sxy += dx * (v - my); szy += dz * (v - my);
      }
    }
    var lim = (maxTilt == null) ? 1.0 : maxTilt;
    var bx = sxx > 0 ? Math.max(-lim, Math.min(lim, sxy / sxx)) : 0;
    var bz = szz > 0 ? Math.max(-lim, Math.min(lim, szy / szz)) : 0;
    var below = 0, above = 0;
    for(i = 0; i < n; i++){
      for(j = 0; j < n; j++){
        v = grid[i * n + j];
        if(!isFinite(v)) continue;
        var r = v - (my + bx * (i - (n - 1) / 2) * spacing
                        + bz * (j - (n - 1) / 2) * spacing);
        if(r < -below) below = -r; else if(r > above) above = r;
      }
    }
    return {y0: my, dydx: bx, dydz: bz, below: below, above: above, finite: finite};
  };

  //--- settling the fit's inputs --------------------------------------------------------
  //⚠⚠ A DISCONTINUOUS SLAB IS A FLICKERING PENUMBRA, and this only became visible once there
  //WAS a penumbra (2026-08-26, Dante: "the edge spasms about on and off, changing shape slightly
  //or a lot if it's near another object"). Two of the fit's three inputs are step functions of
  //where the camera is standing:
  //
  //  the FLOOR is min() over a grid of height samples, so it jumps by a whole sample step the
  //  moment a lower sample slides into the window — every frame, while walking;
  //  the PAD is the tallest caster whose bounds OVERLAP the footprint, so an object sitting on
  //  the boundary toggles it on and off as the camera jitters.
  //
  //Neither mattered while the shadow edge was a cliff: a slab change just moved a binary step
  //sub-texel. Now they are the whole picture. Measured on cascade 0 at a 26 degree sun, the
  //reading at 75% coverage: 0.215 as it stands, 0.296 if the floor drops 25 cm, 0.377 if it
  //drops 50 cm, and 0.278 if a 20 m tree walks into the footprint. Those are per-frame jumps.
  //
  //So the inputs are SETTLED before they reach fit(). Not smoothing for its own sake: a slow
  //drift in shadow softness is invisible, a per-frame step is a spasm, and these two functions
  //are the difference.

  //For a quantity that must never UNDER-cover — the caster pad, the terrain relief. Too small
  //and a caster falls out of the frustum and stops casting entirely, so it grows the instant it
  //is asked to and only relaxes gradually. `rate` is the per-frame fraction of the gap.
  C.settleCover = function(prev, target, rate){
    if(!(prev > 0) || !isFinite(prev)) return target;
    if(target >= prev) return target;
    var r = (rate == null) ? 0.06 : rate;
    return prev + (target - prev) * r;
  };

  //The mirror of settleCover, for a quantity that must never sit ABOVE its target: the fill
  //plane's intercept.
  //
  //⚠⚠ THIS ONE IS NOT A SYMMETRIC CHASE, AND IT WAS, AND THAT WAS A FULL-SCREEN BLACK FLASH.
  //A fill plane below the ground is merely conservative — less penumbra, nothing more. A fill
  //plane ABOVE the ground is nearer the light than every receiver under it, so the whole
  //cascade reads occluded. A symmetric chase spends several frames above the target every time
  //the target drops, which is every time the camera moves onto lower ground. So: DOWN at once,
  //up gradually. The pop that costs is a brightening of the penumbra, which is invisible next
  //to a cascade-wide blackout — and the plane is a least-squares MEAN over a snapped lattice,
  //so its drops are small to begin with.
  C.settleUnder = function(prev, target, rate){
    if(prev == null || !isFinite(prev)) return target;
    if(target <= prev) return target;
    var r = (rate == null) ? 0.15 : rate;
    return prev + (target - prev) * r;
  };

  //For a quantity that only has to be ROUGHLY right because the caller compensates for the
  //residual lag — the fill plane's TILT, whose lag is paid for by lowering the intercept.
  //Chases symmetrically, and snaps when the target has moved further than `snapAt` (a teleport,
  //a new cascade, a world reload) rather than sliding across the map for a second.
  C.settleTrack = function(prev, target, rate, snapAt){
    if(prev == null || !isFinite(prev)) return target;
    var jump = (snapAt == null) ? 8.0 : snapAt;
    if(Math.abs(target - prev) > jump) return target;
    var r = (rate == null) ? 0.15 : rate;
    return prev + (target - prev) * r;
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
