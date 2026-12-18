//WaterSolve — steady-state hydrology bake: authored INTENTS in, water FIELDS out.
//
//This is the water system's keystone (see ../../../../../a-water/a-land-water-contract.md,
//§1): the user authors what they MEAN — a global sea level, lakes as "water surface at
//this height here" bits, sources that emit indefinitely, sinks that absorb — and the
//solve derives everything a renderer or exporter needs: where water is, how high it
//sits, how fast and which way it moves, how rough it is, and where it falls off cliffs.
//No transient CFD: every question here has a closed-form steady-state answer on a
//heightfield, which is why this runs in seconds, not on a supercomputer.
//
//PURE COMPUTE. No DOM, no Three, no director coupling — plain typed arrays in and out,
//same contract as ErosionBake so it drops into a classic Web Worker via importScripts.
//
//THE PIPELINE (each stage feeds the next):
//  1. Priority-flood fill (Barnes 2014) → F: every pit raised to its spill level with a
//     tiny monotone gradient, so all water has a strictly descending path off the map.
//     F is both the flow-routing surface AND the "how full can this basin get" oracle.
//  2. D8 steepest-descent routing on F + topological discharge accumulation. Unlike the
//     erosion bake (uniform rain, A[i]=1 per cell), discharge here is INJECTED: sources
//     add their authored m³/s, overflowing lakes add an outlet proportional to their
//     area, optional ambient runoff rains a little everywhere. Sinks and a gentle
//     per-km decay absorb — conservation is deliberately magical (see the contract:
//     water appears at the volume the author implied and excess quietly vanishes).
//  3. Body claiming: ocean = border flood at sea level; user lakes fill their basin to
//     min(requested, spill) — asking for MORE than the spill turns the excess into an
//     outlet river, which is exactly the "set it high and let it carve" behaviour;
//     natural depressions that a routed river flows into fill themselves (auto-lakes).
//  4. River hydraulics per channel cell: width from hydraulic geometry (w ∝ √Q,
//     Leopold–Maddock), depth from Manning's equation, velocity = Q/(w·d), and the
//     FROUDE number Fr = v/√(g·d) classifies the regime — Fr≪1 calm (FFT-plane water),
//     Fr≳1 whitewater (wave-particle water), bed slope past the threshold = waterfall.
//     Each channel cell stamps a stadium `width` across so rivers have bodies, not
//     centrelines; the surface over the stadiums is the harmonic extension of the
//     centreline (flat across, continuous along), hollows that close fill, ponds a creek
//     runs through stand at their outlet, and edges nothing contains come down to the
//     ground (stages 5b-5e: the 2026-09-18 "water floating in the air" fix).
//
//UNITS. Heights are NORMALIZED 0..1 of geom.vScale (the world's vertical span), like
//every other bake input. Discharge is m³/s, velocities m/s, depths/widths meters —
//hydraulics live in physical units and only surface heights cross the normalized
//boundary. Intent positions are CELL coordinates (the caller converts from world; this
//engine never sees world XY), intent levels are normalized heights.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;
  var DEG2RAD = Math.PI / 180;
  var GRAVITY = 9.81;

  var DEFAULTS = {
    //--- discharge budget (the magical-conservation knobs) ---
    outletPerKm2:       2.0,    //m³/s of outlet river per km² of lake surface when the
                                //requested level tops the basin's spill (min floor below).
    outletFloorM3s:     0.4,    //smallest overflow outlet — a lake bit on a slope with no
                                //real basin still "produces water out of the lower areas".
    weirCrestM:         4.0,    //effective crest length (m) of the overflow notch for the
                                //broad-crested weir term: q ≈ 1.7·L·H^1.5 — raising the
                                //lake slider ABOVE the rim now widens its outlet river
                                //instead of only the area term deciding.
    weirHeadCapM:       6.0,    //head (m above spill) beyond which the weir term stops
                                //growing — a 40 m over-ask stays a river, not a flood.
    standingPitMinDepthM: 0.5,  //a closed hollow shallower than this cannot hold a pressure lake's
                                //water: it drains on (see _standingLabels).
    lakeArmDropM:       1.5,    //a lake with a Min Lake Width carries on past its crest only over
                                //ground at most this far below that crest (no lake over a lip).
    maxLakeOutlets:     6,      //a pressure lake pours from up to this many low edges
                                //(lowest crests first; the total is ONE weir at max head,
                                //split ∝ each notch's own head^1.5).
    outletSepM:         40,     //minimum spacing between those pour points, so a long low
                                //rim reads as a few distinct rivers, not a curtain.
    rainRunoffPerKm2:   0,      //m³/s ambient runoff per km² (0 = rivers only where authored).
    riverAbsorbPerKm:   0.02,   //fraction of discharge lost per km travelled — the soft
                                //absorption that keeps an accidental overflow from flooding
                                //the whole map ("it comes at the volume set... though we
                                //might want to make some of it get absorbed").
    //--- channel hydraulics ---
    minRiverDischarge:  0.05,   //m³/s below which a channel is damp ground, not water.
    manningN:           0.035,  //Manning roughness (natural channel, some stones/weeds).
    widthK:             4.0,    //width = widthK·√Q meters (Leopold–Maddock exponent 0.5).
    minRiverWidthM:     1.5,    //...but never narrower than this, nor shallower than minRiverDepthM: the
    minRiverDepthM:     0.3,    //1 m water tiles drew a thinner creek as a ribbon that blinked in and out,
                                //and a-water fades water under 3 cm (Dante 2026-10-25: "a minimum width
                                //and depth they can't go below so that there's always something there")
    maxRiverWidthM:     80,     //hydraulic-geometry cap so a flood stays a river.
    minChannelSlope:    1e-4,   //slope floor for Manning (dead-flat reaches still flow).
    flowTangentCells:   3,      //a creek's current heads along the chord this many cells up and down its stem
    reachSlopeCells:    8,      //Manning slope is measured over this many cells down the flow
                                //path, not one D8 step: a single step reads any flat patch (a
                                //filled pit, a carved bed) as slope 0, and Manning then puts
                                //~2 m of water on a 0.3 m creek.
    //--- regime classification ---
    froudeWhitewater:   1.0,    //Fr where energy saturates to 1 (critical flow = whitewater).
    waterfallSlopeDeg:  30,     //bed slope along the channel beyond which a cell is a fall.
    waterfallMinDropM:  2,      //segments dropping less than this are culled (rapids, not falls).
    waterfallUnsitedSlopeDeg: 40, //on CARVED ground (fall sites known), a fall no site was made for must be
                                //at least this steep over its drop (hysteresis: the carve nudges 28° reaches
                                //past waterfallSlopeDeg, and each came back as a fall with no site)
    waterfallMinDischargeM3s: 0.5, //...and carrying less than this: a trickle down a face is a
                                //steep creek, not a fall (matches the shallow-water pass's floor).
    //--- routing ---
    forkMinShare:       0.2,    //a clear fork (two downhill runs with a wedge between them)
                                //splits the flow when the weaker arm takes at least this
                                //share (∝ drop^4); 0 = never fork (pure single-path routing).
    spillForkRiseM:     2.0,    //a pond a river runs through also pours over a SECOND notch when
                                //raising its water this much (or its weir head, if more) would
                                //reach it, split ∝ (raised level − sill)^1.5 (Dante 2026-10-25:
                                //"ask if both paths would fill if the water raised up"). 0 = off.
    spillForkMinShare:  0.05,   //...when that notch takes at least this share
    spillForkShareFloor: 0.2,   //...and then at least this much: a notch near the edge of the rise took a sliver
                                //(7%), and a small terrain edit tipped it between a trickle and nothing
    spillForkMaxCells:  40000,  //...searching at most this many cells round the pond for it
    spillForkMaxWays:   2,      //...and pouring over at most this many notches besides its own
    spillForkSillM:     0.05,   //a carved fork's mouth stands this far above the main outlet's sill
    spillForkApartM:    10,     //...and a ridge at least spillForkRidgeM high stands between the two ways this
    spillForkRidgeM:    0.5,    //far down them: two lines running side by side down one slope are one outlet
    spillForkMouthsApartM: 60,  //...and they reach the sea (or a lake) at least this far apart: a creek's bank
                                //overflowing into the sea beside its own mouth is no second river (sunken-shores'
                                //bank spills: 49 m at most; Dante's two forks: 98-131 m)
    breachDams:         true,   //a small closed hollow on the way down is a DAM, not a lake: the route cuts
                                //through its rim instead of filling it and leaving over the lowest point of
                                //the rim, wherever that is (see _breachDams)
    breachMaxDepthM:    1.0,    //...a hollow at most this deep (deeper is a basin: it fills, as before)
    breachMaxCutM:      1.5,    //...through ground standing at most this far over the hollow's floor
    breachMaxLengthM:   12,     //...over at most this long a cut
    breachMinDepthM:    0.02,   //...and at least this deep (shallower, the graded fill already runs across it)
    routeWander:        0.5,    //0 = pure D8 (steepest neighbour always wins — parallel
                                //streams on a smooth planar slope NEVER merge, the classic
                                //D8 artifact), 1 = full ρ8-style stochastic descent
                                //(neighbour picked ∝ drop², deterministic per cell). The
                                //wander makes nearby streams random-walk laterally until
                                //they meet — and D8 paths that join never split again.
    //--- channel carving (carveChannels: the generated "Channels" terrain layer) ---
    carveStepChutes:    true,   //carve reaches steeper than carveStepSlopeDeg into steps (1b)
    carveStepSlopeDeg:  25,
    carveStepHeightM:   2.5,    //each step's drop: above waterfallMinDropM so every one is a fall
    //--- fall sites (1c; Dante 2026-09-23, "the river owns its falls") ---
    carveFallSites:     true,   //every fall becomes ONE canonical shape: a level approach tread, a
                                //straight lip square to the reach, a vertical face, a plunge pool
                                //at the landing. Exported per step so a-water stops guessing lips.
    carveFallMaxStepM:  0,      //tallest single step; 0 = no limit, a sheer face is one plunge (Dante,
                                //after seeing the 8 m gorge staircase). Chutes still become steps.
    carveFallPoolK:     0.3,    //plunge pool depth / step drop (LOOK KNOB, Dante)
    carveFallApproachM: 3,      //flat tread before each lip (the sheet's lead-in), at least
    carveFallApproachK: 1,      //...and before a cascade's first lip, this x the wet width (grabby)
    carveFallShoulderM: 1.5,    //dry rock shelf each side of the water at the lip and pool: at least
    carveFallShoulderK: 0.25,   //...this x the wet width
    carveFallMaxCutM:   15,     //deepest a site may dig into the hill: treads cut back (a gorge) or
                                //ground past the lip cut down to the foot (pools not counted); a
                                //site needing more is left to the plain carve
    carveFallBasic:     true,   //a run the full site cannot take gets a BASIC site (one plunge at the
                                //brink, no gorge, any approach) instead of none
    carveFallBasicCutK: 1.5,    //...whose cut may reach this x its drop (or carveFallMaxCutM if more)
    carveFallBlendM:    3,      //shaped band past the shoulders, fading back to the ground: at least
    carveFallBlendK:    0.3,    //...this x the wet width
    carveDeepenMaxM:    4,      //a channel whose bank cannot be raised high enough (carveMaxBankFillM) is
                                //cut deeper instead, by up to this (0: off; it leaked over the bank)
    carveDeepenEaseK:   0.5,    //...the reach above eases down to it no steeper than this x the fall slope
    carveApproachTaperK: 0.4,   //a cascade's first approach narrows upstream to this x the wet width (the creek's
                                //own), widening smoothly to the lip: a funnel, not a box (Dante 2026-10-25). 1 = off
    carveApproachFullM: 2,      //...and holds the full wet width this far back from the lip (the sheet's lead-in)
    carveApproachMaxCutM: 1,    //a site's level approach stops where it would cut deeper than this into
                                //the creek above it (deeper, its top was a headwall: a new fall, no site)
    carveFallAxisSnapDeg: 6,    //a lip within this of a grid axis/diagonal is laid ON it (FUDGE:
                                //square to the reach within 6°, but a straight row of cells, no jog)
    carveFallScourRimK: 0.5,    //sea landings: share of the scoured sand piled in a rim round
                                //the pool (Dante: "a bit of rising ... in a ring about it")
    carveLakeRimM:      1,      //within this of an authored lake's water the carve never cuts below the
                                //lake's crest (its lowest edge): a creek's trench must not lower the rim
                                //the lake pours over, or drain the lake (checkerboard-islands, 2026-12-16).
    carvePondLeadM:     12,     //a creek leaving a pond is cut back INTO the pond, up to this far, until the
                                //pond's floor is as low as the creek's bed (1f): no dam between the two
    carveRunoutM:       12,     //a fall landing within this of the sea or a lake (or carveRunoutWidths x the
    carveRunoutWidths:  3,      //river's width, if more) runs out to it as ONE even channel (1e)...
    carveRunoutSlope:   0.02,   //...rising this much per metre from the mouth back to the fall's foot
    carveRunoutMaxCutM: 2,      //...unless that cuts deeper than this below the plain carve's bed
    carveMaxCutM:       3,      //deepest a creek trenches through a rise along its reach. Past
                                //this it stops carving and follows the ground, leaving the pit
                                //behind the rise for the re-solve to fill as a lake that spills
                                //over it ("trench small, lake big", decided with Dante
                                //2026-09-14). At 40 m the routes the solve takes through
                                //filled pits on a jagged mountain became 40-77 m slot canyons.
    carveMinSlope:      0.004,  //carved beds fall at least this much per metre along the flow.
                                //A flat trench floor makes the re-solve's Manning depth jump to
                                //its slope floor (1.96 m for a 12.5 m³/s creek) and the water
                                //dome over its banks.
    carveEdgeMarginM:   0.5,    //a disc may cut at most this much deeper than its own centre
                                //(keeps a fall's foot from trenching back up the fall face).
    carveMaxFillM:      1.0,    //most the channel FLOOR may be raised (on a cross-slope).
    carveMaxBankFillM:  3.0,    //most a BANK may be raised. Its own cap, because 1 m could not
                                //build a lip on a cross-slope: the ground a metre outside the
                                //stamped channel stayed BELOW the water surface, dry, and the
                                //creek rendered as a ribbon of water floating over the hillside
                                //(a-water browser round 7). Measured on island-sholes: 17% of
                                //the dry cells beside flowing water sat under its level, by
                                //1.2 m at p90 and 4.1 m at p99. Matches carveMaxCutM, so a
                                //creek may trench 3 m and bank 3 m and no further.
    carveBankK:         0.5,    //bank band width = max(2 cells, carveBankK · channel width).
    carveIncisionK:     0.1,    //the river's surface sinks this x its width below the old ground (a channel cut
                                //into the land, its walls framing the water: 1d)...
    carveIncisionMaxM:  1,      //...at most this deep...
    carveIncisionFallWidths: 4, //...easing in over this many river widths below a fall or a channel's head (a reach
                                //that ENDS at a fall is not incised: its site is planned from the creek's own level)
    carveBedFlatK:      0.9,    //the channel bed is flat out to this share of the half-width, then a bank rises to the
                                //surface at the edge.
    carveFreeboardM:    0.15,   //how far the bank lip stands above the water surface.
    carveSmoothPasses:  3,      //along-reach smoothing of the surface before carving (the
                                //ground under a D8 path zig-zags cell to cell).
    carveSourcePool:    true,   //a source on open ground (a dome's cap) gets a SPRING POOL: a
                                //disc as wide as the shallow-water pass spreads the source's
                                //inflow over, banked all round, so it drains down its own
                                //channel and not every way at once. island-sholes' oval island
                                //sent its two summit sources down six gullies without it (8.3x
                                //the ground D8 wetted). Only when the caller passes opts.sources.
    //--- the carve <-> shallow-water loop (WaterCarveLoop; only with settings.water.params.lbm) ---
    carveIterations:    3,      //most rounds of "solve the shallow water, find where it leaves
                                //the channel, fix that" after the first carve. The best round ships.
    carveSpillTarget:   1.3,    //stop once the shallow water wets at most this many times the
                                //ground D8 wetted.
    carveKeepShare:     0.25,   //a gully the shallow water finds on its own becomes a carved side
                                //channel when it carries at least this share of the channel's
                                //discharge; anything less is walled off.
    carveKeepMinDepthM: 0.05,   //...and runs at least this deep (median), so a sheet is never kept.
    carveWallM:         4,      //width of the crest raised where water leaves the channel; it
                                //blends back to the ground over the same width again.
    //--- a water surface that meets the ground (2026-09-18: the "floating creek" fix) ---
    stampBelowBedM:     0.5,    //the channel's surface is flat ACROSS the flow (5b), so a cell
                                //lower than its centreline's bed is deeper than the channel. It
                                //may be deeper by at most this; past it (a bank that falls away
                                //down a hillside) the surface follows the ground.
    pocketMaxM2:       100,    //(pocketMaxCells, as an area: the larger of the two. 400 cells was 100 m² on the
                                //0.5 m grids it was tuned on, 25 m² on a small world's 0.25 m one)
    pocketMaxCells:    400,    //a dry hollow beside a creek or a raised pond, lower than the water
                                //next to it, fills when it closes within this many cells (ground
                                //rising above the water all round it). One that doesn't close is a
                                //spill the D8 routing cannot split off, and stays dry.
    stampSmoothSweeps:  24,     //Jacobi sweeps relaxing the channel surface between its pinned
                                //centreline cells (5b); ~ the widest channel's half-width² in cells.
    pondRaiseMaxM:      1.0,    //an auto-pond a creek flows through stands at its OUTLET's water
                                //surface (the head over its rim), not at the rim; at most this much
                                //above the rim.
    edgeMinDepthM:      0.15,   //the edge ramp never takes water shallower than this (5e). At
                                //2 cm it left 36-47% of island-sholes' creek cells as films lying
                                //on the ground: z-fighting everywhere, and holes where the ground
                                //rose through them (browser round 10, 2026-09-18). 15 cm keeps
                                //films under 6% and still caps an unheld edge at 15 cm proud.
    sectionHydraulics:  true,   //solve each channel section's depth on the ground's cross-section
    brinkDrawdown:      true,   //upstream of a fall the water draws down to critical depth at the
                                //lip (gradually-varied flow), capping Manning's normal depth
    brinkReachM:        80,     //...integrated this far up the creek at most
    fallSiteBrinkStandM: 1,     //a fall site's tread water may stand at most this deep (or 3x the tread's
                                //depth) over ground that falls away just behind an off-axis lip; past it
                                //the cell is dry (it hung as a slab over the face). The brink row keeps it.
    fallHeadingMaxTurnDeg: 30,  //a fall's exported heading (the reach chord) may differ from its own
                                //lip→foot run by at most this; past it the run wins (creek turning
                                //at the lip: the sheet looped up and over to reach its foot)
    backwaterMaxM:      1.5,    //a creek surface lower than the water just below it backs up to it, by at most this
    lakeTongueSlope:    0.35,   //water leaving an authored lake comes down from the lake's surface at this slope
    lakeTongueMaxM:     1.5,    //...from at most this far over its rim
    brinkMaxRiseM:      0,      //...and the surface may rise at most this much toward a lip (m per
                                //step): a steep approach runs shallower than the brink's critical
                                //depth, and flooring the lip at yc made it jut above the creek
    sectionMaxDepthM:   20,     //...searching up to this far above its low point
    velocityFluxScaleMin: 0.5,  //6b: bounds on the per-section speed rescale that makes depth × speed
    velocityFluxScaleMax: 4,    //across a channel carry its discharge (a sliver section can't run away).
    edgeRampMaxM:       6,      //how far (m) that edge ramp reaches in from its edge. Unbounded, it
                                //climbed a creek 0.1 m per metre from any low edge, flattening every
                                //reach steeper than 10% (and 180 m of creek above an 18 m fall) to a
                                //15 cm film: the exported water carried 1/7 of its discharge
                                //(falls-lab, 2026-09-22). The ramp is a bank's, a few metres wide.
    edgeSurfaceSlope:   0.1,    //where flowing water meets ground LOWER than its surface that no
                                //pocket fill could contain, the surface comes down to that ground
                                //at this slope (m/m) instead of ending in the air above it.
    //--- body claiming ---
    minLakeDepthM:      0.05,   //ponds shallower than this are puddles — ignored.
    autoPondMinWidths:  2,      //...but a hollow smaller than this x (the creek's width)² stays creek (0 = any size)
    autoPondMaxDepthM:  0.6,    //...when it is also shallower than this
    autoLakes:          true,   //rivers flowing into an unclaimed depression fill it to spill.
    //--- water-type seeds (indices into simulation.waterTypes; the Look layer paints over) ---
    typeOcean: 0, typeLake: 1, typeRiver: 2, typeWhitewater: 3,
    whitewaterTypeAt:   0.75    //energy above which a river cell seeds the whitewater type.
  };

  //WORLD SCALE. The defaults were tuned on 1-4 km worlds. On checkerboard-islands (256 m, islands
  //40-60 m across, 2026-12-16) a default source (12.5 m³/s) and a lake 1.4 m over its rim
  //(11.45 m³/s) each ran a 10-14 m river down a hill narrower than four of them, and a fall site
  //cut 5.6 m into it. A world smaller than WORLD_SCALE_REF_M scales the river-SIZE defaults:
  //discharge by s² (so widths, ∝ √Q, by s), a lip's crest length and a site's cut depth by s.
  //Floors that exist for the 1 m water tiles (minRiverWidthM/DepthM) stay in metres. Only
  //defaults scale: a value the author set is used as given.
  var WORLD_SCALE_REF_M = 1024, WORLD_SCALE_MIN = 0.25;
  function worldScale(worldX, worldZ){
    if(!(worldX > 0) || !(worldZ > 0)) return 1;
    var s = Math.sqrt(worldX * worldZ) / WORLD_SCALE_REF_M;
    return s >= 1 ? 1 : (s < WORLD_SCALE_MIN ? WORLD_SCALE_MIN : s);
  }
  var _SCALED_SQ = ['outletFloorM3s', 'outletPerKm2', 'waterfallMinDischargeM3s'];   //discharges: x s²
  var _SCALED_LIN = ['weirCrestM', 'carveFallMaxCutM'];      //lengths: x s

  function _mergeParams(p, geom){
    var out = {}; p = p || {};
    for(var k in DEFAULTS){ if(DEFAULTS.hasOwnProperty(k)){
      out[k] = (p[k] === undefined || p[k] === null) ? DEFAULTS[k] : p[k];
    }}
    var sc = geom && geom.worldScale > 0 && geom.worldScale < 1 ? geom.worldScale : 1;
    if(sc < 1){
      var i2;
      for(i2 = 0; i2 < _SCALED_SQ.length; i2++) if(p[_SCALED_SQ[i2]] == null) out[_SCALED_SQ[i2]] *= sc * sc;
      for(i2 = 0; i2 < _SCALED_LIN.length; i2++) if(p[_SCALED_LIN[i2]] == null) out[_SCALED_LIN[i2]] *= sc;
    }
    return out;
  }

  //8-neighbourhood: dx, dy, distance-in-cells. Shared by flood, routing and stamping.
  var _NB = [
    [-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1],
    [-1, -1, 1.41421356], [1, -1, 1.41421356], [-1, 1, 1.41421356], [1, 1, 1.41421356]
  ];

  //Priority-flood depression fill (Barnes 2014) — same construction as the erosion
  //bake's: seed the border into a min-heap, claim inward at max(height, rim + eps).
  //The eps gradient matters twice here: it routes flow ACROSS filled ponds to their
  //spill (a river entering a lake exits at the outlet with no special casing), and it
  //keeps every riverbed strictly descending off the map.
  //
  //eps is a PARAMETER because the solve needs the fill twice: with eps for ROUTING,
  //and with eps = 0 for SPILL LEVELS. The eps chains accumulate along flats — on a
  //plateau the eps-filled surface sits eps·(run length) ABOVE the true ground, so a
  //lake claimed against it pours over its own rim and floods everything connected
  //below (round 7's drowned world). The eps-0 fill's values are exact ground heights,
  //so containment comparisons against it are float-exact.
  //_breachDams(g, w, h, o) — DAMS ARE BREACHED, NOT FILLED (Dante, 2026-11-11: "It'll be like 'Oh
  //I'll just take this other path instead!' It will crawl along the tops of walls, climb walls,
  //jump over them, anything but take the actual river paths").
  //The fill treats every closed hollow alike: water rises in it until it reaches the lowest point
  //of its rim and leaves THERE. On sculpted ground a channel's floor is never monotone: a rise of a
  //few decimetres across it closes a hollow behind it, and the lowest point of that hollow's rim
  //is as often on the channel's side as down it. Fifteen centimetres between two sills decided
  //which valley sunken-shores' lake emptied into; 44 ponds stood on its rivers, each one a place
  //the water could turn off its path.
  //A hollow that is shallow (breachMaxDepthM) and whose floor can be let out through a short
  //(breachMaxLengthM), low (breachMaxCutM over the floor) cut is noise on a path, not a basin. Each
  //such hollow gets the CHEAPEST cut from its floor to ground lower than its floor: the least
  //rock removed (sum of the ground's height over the floor along the way), so a bump across a
  //channel wins over a bank beside it. The cut runs level from the floor, then down to the ground
  //it reaches. Deeper or better-walled hollows are left to the fill: they are lakes.
  //Never a hollow that holds a lake marker or painted lake, a dry zone, or anything at or under
  //the sea. Returns { g (a copy, cut), breached, cells } — the caller's grid is not touched.
  //carveChannels trenches the creek through a rise along its route already, so once the route
  //runs through a breach the terrain itself is cut there by the Channels layer.
  function _breachDams(g, w, h, o){
    var n = w * h, F0 = _priorityFlood(g, w, h, 0);
    var out = Float32Array.from(g), stats = { breached: 0, cells: 0, hollows: 0 };
    var label = new Int32Array(n).fill(-1), queue = new Int32Array(n);
    var keep = o.keep || null, tiny = 1e-7;
    var maxLen = Math.max(1, o.maxLengthCells), minD = o.minDepthN, maxD = o.maxDepthN, maxCut = o.maxCutN;
    var seaN = o.seaLevelN;
    //the search: a small binary heap over (cost, cell), and per-search maps
    var best = new Map(), from = new Map(), steps = new Map();
    var hc = [], hv = [];
    var push = function(c, v){
      var i = hc.length; hc.push(c); hv.push(v);
      while(i > 0){ var p = (i - 1) >> 1; if(hv[p] <= hv[i]) break;
        var tc = hc[p]; hc[p] = hc[i]; hc[i] = tc; var tv = hv[p]; hv[p] = hv[i]; hv[i] = tv; i = p; }
    };
    var pop = function(){
      var c = hc[0], lc = hc.pop(), lv = hv.pop();
      if(hc.length){ hc[0] = lc; hv[0] = lv; var i = 0;
        for(;;){ var a = 2 * i + 1, b = a + 1, m = i;
          if(a < hc.length && hv[a] < hv[m]) m = a;
          if(b < hc.length && hv[b] < hv[m]) m = b;
          if(m === i) break;
          var tc = hc[m]; hc[m] = hc[i]; hc[i] = tc; var tv = hv[m]; hv[m] = hv[i]; hv[i] = tv; i = m; } }
      return c;
    };
    var id = 0;
    for(var s0 = 0; s0 < n; s0++){
      if(label[s0] >= 0 || !(F0[s0] > g[s0] + tiny)) continue;
      //--- one hollow: the connected cells the fill stands over ---
      var qh = 0, qt = 0, zmin = g[s0], bottom = s0, spill = F0[s0], bad = false;
      queue[qt++] = s0; label[s0] = id;
      while(qh < qt){
        var c = queue[qh++], cx = c % w, cy = (c - cx) / w;
        if(g[c] < zmin){ zmin = g[c]; bottom = c; }
        if(keep && keep[c]) bad = true;
        for(var k = 0; k < 8; k++){
          var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          if(label[j] >= 0 || !(F0[j] > g[j] + tiny)) continue;
          label[j] = id; queue[qt++] = j;
        }
      }
      id++; stats.hollows++;
      var depth = spill - zmin;
      if(bad || depth < minD || depth > maxD) continue;
      if(seaN != null && zmin <= seaN) continue;        //the sea's, or a basin under it
      //--- the cheapest way out: from every cell of the hollow, over ground no more than maxCut
      //over its floor, to the first cell lower than the floor ---
      best.clear(); from.clear(); steps.clear(); hc.length = 0; hv.length = 0;
      for(var q = 0; q < qt; q++){ best.set(queue[q], 0); steps.set(queue[q], 0); push(queue[q], 0); }
      var goal = -1, mine = id - 1;
      while(hc.length){
        var cv = hv[0], cc = pop();
        if(cv > best.get(cc) + 1e-12) continue;
        if(label[cc] !== mine && out[cc] < zmin){ goal = cc; break; }
        var st = steps.get(cc);
        if(st >= maxLen) continue;
        var x0 = cc % w, y0 = (cc - x0) / w;
        for(var k2 = 0; k2 < 8; k2++){
          var x1 = x0 + _NB[k2][0], y1 = y0 + _NB[k2][1];
          if(x1 < 0 || x1 >= w || y1 < 0 || y1 >= h) continue;
          var j2 = y1 * w + x1;
          if(label[j2] === mine) continue;
          var over = out[j2] - zmin;
          if(over > maxCut) continue;                   //a wall, not a bump
          if(keep && keep[j2]) continue;
          //rock removed (the ground's height over the floor), with a little for length so that
          //among cuts through nothing the shortest wins
          var nv = cv + (over > 0 ? over : 0) * _NB[k2][2] + 1e-6 * _NB[k2][2];
          var ob = best.get(j2);
          if(ob === undefined || nv < ob){ best.set(j2, nv); from.set(j2, cc); steps.set(j2, st + 1); push(j2, nv); }
        }
      }
      if(goal < 0) continue;
      //--- cut: level at the floor from the hollow out, never raising, then the goal's own ground ---
      var c2 = from.get(goal), cut = 0;
      while(c2 !== undefined && label[c2] !== mine){
        if(out[c2] > zmin){ out[c2] = zmin; cut++; }
        c2 = from.get(c2);
      }
      //...and inside the hollow, from where the cut leaves it back to the floor's lowest cell, the
      //ground already lies under the old water: nothing to cut.
      if(cut){ stats.breached++; stats.cells += cut; }
    }
    return { g: out, breached: stats.breached, cells: stats.cells, hollows: stats.hollows };
  }

  function _priorityFlood(g, w, h, eps){
    var n = w * h, EPS = eps;
    var F = Float32Array.from(g);
    var visited = new Uint8Array(n);
    var hIdx = new Uint32Array(n), hKey = new Float32Array(n), hs = 0;
    function hpush(i, k){
      var c = hs++; hIdx[c] = i; hKey[c] = k;
      while(c > 0){
        var p = (c - 1) >> 1;
        if(hKey[p] <= hKey[c]) break;
        var ti = hIdx[p], tk = hKey[p];
        hIdx[p] = hIdx[c]; hKey[p] = hKey[c]; hIdx[c] = ti; hKey[c] = tk; c = p;
      }
    }
    function hpop(){
      var top = hIdx[0]; hs--;
      if(hs > 0){
        hIdx[0] = hIdx[hs]; hKey[0] = hKey[hs];
        var c = 0;
        for(;;){
          var l = 2 * c + 1, r = l + 1, m = c;
          if(l < hs && hKey[l] < hKey[m]) m = l;
          if(r < hs && hKey[r] < hKey[m]) m = r;
          if(m === c) break;
          var ti = hIdx[m], tk = hKey[m];
          hIdx[m] = hIdx[c]; hKey[m] = hKey[c]; hIdx[c] = ti; hKey[c] = tk; c = m;
        }
      }
      return top;
    }
    var x, y, i;
    for(x = 0; x < w; x++){
      i = x;                 if(!visited[i]){ visited[i] = 1; hpush(i, F[i]); }
      i = (h - 1) * w + x;   if(!visited[i]){ visited[i] = 1; hpush(i, F[i]); }
    }
    for(y = 1; y < h - 1; y++){
      i = y * w;             if(!visited[i]){ visited[i] = 1; hpush(i, F[i]); }
      i = y * w + w - 1;     if(!visited[i]){ visited[i] = 1; hpush(i, F[i]); }
    }
    while(hs > 0){
      i = hpop();
      var cx = i % w, cy = (i - cx) / w, fi = F[i];
      for(var k = 0; k < 8; k++){
        var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        var j = ny * w + nx;
        if(visited[j]) continue;
        visited[j] = 1;
        var lim = fi + EPS;
        if(F[j] < lim) F[j] = lim;
        hpush(j, F[j]);
      }
    }
    return F;
  }

  //Integer hash → [0,1). Deterministic per cell, so re-solving the same terrain at the
  //same resolution reproduces the same rivers exactly (no reshuffle on Re-solve).
  function _hash01(i){
    i = Math.imul(i ^ (i >>> 16), 0x45d9f3b);
    i = Math.imul(i ^ (i >>> 16), 0x45d9f3b);
    i ^= i >>> 16;
    return (i >>> 0) / 4294967296;
  }

  //D8 descent on the filled surface + a topologically ordered cell list.
  //Returns { down, order }: down[i] = downstream index or -1 (drains off the border);
  //order = every cell, upstream before downstream (Kahn on flow-graph in-degree), so a
  //single forward pass over it can push any quantity downstream.
  //
  //`wander` blends pure D8 (0: steepest neighbour always wins) toward ρ8-style
  //stochastic descent (1: neighbour picked with probability ∝ drop², via the per-cell
  //hash). Pure D8 on a smooth planar slope locks every stream to the same one of 8
  //directions — parallel rivers a few cells apart run to the edge without ever meeting.
  //The weighted pick makes each path wander laterally (expectation still down the true
  //aspect); wandering neighbours meet, and once two D8 paths share a cell they are one
  //river forever. In carved valleys the trunk's drop dominates the weights, so real
  //channels barely feel it. Descent stays strictly downhill on F either way — the flow
  //graph is acyclic and every path still drains off the map.
  //The radius-2 ring (16 cells) walked clockwise from east, [dx, dy, dist], for fork detection.
  var _RING2 = (function(){
    var out = [], x, y;
    for(y = 0; y <= 2; y++) out.push([2, y]);
    for(x = 1; x >= -2; x--) out.push([x, 2]);
    for(y = 1; y >= -2; y--) out.push([-2, y]);
    for(x = -1; x <= 2; x++) out.push([x, -2]);
    for(y = -1; y < 0; y++) out.push([2, y]);
    return out.map(function(o){ return [o[0], o[1], Math.sqrt(o[0] * o[0] + o[1] * o[1])]; });
  })();

  //The downhill 8-neighbour of (x, y) that steps toward ring cell `pk` (the neighbour within
  //one cell of it) with the steepest drop and the ground falling, never `not`. −1 if none.
  function _armStep(F, g, w, x, y, pk, not){
    var i = y * w + x, best = -1, bestD = 0;
    for(var k = 0; k < 8; k++){
      var dx = _NB[k][0], dy = _NB[k][1];
      if(Math.abs(pk[0] - dx) > 1 || Math.abs(pk[1] - dy) > 1) continue;
      var j = (y + dy) * w + (x + dx);
      if(j === not || g[j] >= g[i]) continue;
      var d = (F[i] - F[j]) / _NB[k][2];
      if(d > bestD){ bestD = d; best = j; }
    }
    return best;
  }

  //_routeFlow(F, w, h, wander, g, forkMinShare, forkMaxDropN) → { down, down2, frac2, order, forks }
  //One downstream cell per cell (D8, or ρ8 with wander), plus a SECOND one at a clear fork
  //(Dante 2026-10-24: "I have a canyon that splits... the water does not split with it").
  //A fork is two peaks in the drop profile round the cell's radius-2 ring with a deep dip between
  //them on both sides (the wedge between two canyon arms, or its tip), the ground itself (g,
  //not the filled F) falling into both, and the weaker arm taking at least forkMinShare of
  //the flow (shares ∝ drop^4). A plane or a V channel has one peak, so hillsides and creeks
  //keep single paths, and filled flats never fork. Nor does ground steeper than a fall
  //(forkMaxDropN, normalized drop per cell): a waterfall stays one sheet. frac2 is the share
  //sent down down2; wander only picks within the single-path case. F falls strictly along both edges, so the graph stays a DAG and `order`
  //(Kahn over both edges) lists every cell after everything that drains into it.
  function _routeFlow(F, w, h, wander, g, forkMinShare, forkMaxDropN){
    var n = w * h;
    var down = new Int32Array(n);
    var down2 = new Int32Array(n).fill(-1);
    var frac2 = new Float32Array(n);
    var indeg = new Uint16Array(n);
    var useWander = wander > 0.001;
    var useFork = !!g && forkMinShare > 0 && forkMinShare < 0.5;
    var forkDipK = 0.5;
    var wExp = useWander ? 2 / wander : 0;    //wander 1 → drop², 0.5 → drop⁴, → ∞ = argmax
    var cand = new Int32Array(8), cwt = new Float32Array(8);
    var ringJ = new Int32Array(16), ringD = new Float32Array(16);
    var i, x, y, k, forks = 0;
    for(y = 0; y < h; y++){
      for(x = 0; x < w; x++){
        i = y * w + x;
        var best = -1, bestDrop = 0, fi = F[i], nc = 0;
        for(k = 0; k < 8; k++){
          var nx = x + _NB[k][0], ny = y + _NB[k][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          var drop = (fi - F[j]) / _NB[k][2];
          if(drop <= 0) continue;
          if(drop > bestDrop){ bestDrop = drop; best = j; }
          cand[nc] = j; cwt[nc] = drop; nc++;
        }
        if(useFork && nc > 1 && x > 1 && y > 1 && x < w - 2 && y < h - 2){
          //The drop profile round the radius-2 ring (16 cells): its two steepest PEAKS, each
          //with the ground falling into it, are two arms only if the profile dips well below
          //the weaker peak on BOTH arcs between them (forkDipK; uphill counts as a dip). The
          //ring sits two cells out because one cell out a carved fork mouth reads as one
          //lopsided run (0.28, 0.17, 0.12: no sag); two out, the wedge is plainly uphill.
          var r, aR = -1, bR = -1;
          for(r = 0; r < 16; r++){
            var jr = (y + _RING2[r][1]) * w + (x + _RING2[r][0]);
            ringJ[r] = jr;
            ringD[r] = (fi - F[jr]) / _RING2[r][2];
          }
          for(r = 0; r < 16; r++){
            var dr = ringD[r];
            if(dr <= 0 || g[ringJ[r]] >= g[i]) continue;
            var dl = ringD[(r + 15) % 16], dn = ringD[(r + 1) % 16];
            if(dr < dl || dr < dn || (dr === dl && dr === dn)) continue;
            if(aR < 0 || dr > ringD[aR]){ bR = aR; aR = r; }
            else if(bR < 0 || dr > ringD[bR]){ bR = r; }
          }
          //Never on a fall or a cliff face (steeper than waterfallSlopeDeg): a plunge is one sheet,
          //and a rough face split it into strands each taking its own way down (Dante 2026-10-24).
          if(bR >= 0 && !(forkMaxDropN > 0 && ringD[aR] > forkMaxDropN)){
            var weak = ringD[bR], dipOk = true;
            for(var arc = 0; arc < 2 && dipOk; arc++){
              var lo = Infinity, from = arc ? bR : aR, to = arc ? aR : bR;
              for(var st = 1; st < 16; st++){
                var rr = (from + st) % 16;
                if(rr === to) break;
                if(ringD[rr] < lo) lo = ringD[rr];
              }
              if(!(lo <= forkDipK * weak)) dipOk = false;
            }
            var share = 0;
            if(dipOk){
              var wa = Math.pow(ringD[aR], 4), wb = Math.pow(weak, 4);
              share = wb / (wa + wb);
            }
            if(share >= forkMinShare){
              //Each arm leaves by the steepest downhill neighbour next to its peak cell.
              var aJ = _armStep(F, g, w, x, y, _RING2[aR], -1);
              var bJ = aJ >= 0 ? _armStep(F, g, w, x, y, _RING2[bR], aJ) : -1;
              if(bJ >= 0){
                down[i] = aJ; down2[i] = bJ; frac2[i] = share;
                indeg[aJ]++; indeg[bJ]++; forks++;
                continue;
              }
            }
          }
        }
        if(useWander && nc > 1){
          var tot = 0;
          for(k = 0; k < nc; k++){ var t = Math.pow(cwt[k] / bestDrop, wExp); cwt[k] = t; tot += t; }
          var rnd = _hash01(i) * tot;
          for(k = 0; k < nc; k++){ rnd -= cwt[k]; if(rnd <= 0){ best = cand[k]; break; } }
        }
        down[i] = best;
        if(best >= 0) indeg[best]++;
      }
    }
    var order = new Uint32Array(n), head = 0, tail = 0;
    for(i = 0; i < n; i++){ if(indeg[i] === 0) order[tail++] = i; }
    while(head < tail){
      i = order[head++];
      var d = down[i];
      if(d >= 0 && --indeg[d] === 0) order[tail++] = d;
      var d2 = down2[i];
      if(d2 >= 0 && --indeg[d2] === 0) order[tail++] = d2;
    }
    return { down: down, down2: down2, frac2: frac2, order: order, forks: forks };
  }

  //A channel's width (m) for discharge q: hydraulic geometry widthK·√Q, between minRiverWidthM and
  //maxRiverWidthM (and never under half a cell).
  function _riverWidthM(q, P, spacing){
    var wR = P.widthK * Math.sqrt(Math.max(0, q));
    if(wR < P.minRiverWidthM) wR = P.minRiverWidthM;
    if(wR > P.maxRiverWidthM) wR = P.maxRiverWidthM;
    return wR < spacing * 0.5 ? spacing * 0.5 : wR;
  }

  //Kahn over both edges: every cell after everything that drains into it. Null if the graph has
  //a cycle (some cell never comes free).
  function _kahnOrder(down, down2, n){
    var indeg = new Uint16Array(n), i;
    for(i = 0; i < n; i++){
      if(down[i] >= 0) indeg[down[i]]++;
      if(down2[i] >= 0) indeg[down2[i]]++;
    }
    var order = new Uint32Array(n), head = 0, tail = 0;
    for(i = 0; i < n; i++){ if(indeg[i] === 0) order[tail++] = i; }
    while(head < tail){
      i = order[head++];
      var d = down[i];
      if(d >= 0 && --indeg[d] === 0) order[tail++] = d;
      var d2 = down2[i];
      if(d2 >= 0 && --indeg[d2] === 0) order[tail++] = d2;
    }
    return tail === n ? order : null;
  }

  //The ponds rivers run through: connected cells the eps-0 fill (F0) stands over, outside every
  //claimed body, holding a cell with discharge. Each knows its level (F0 is flat over a pit), its
  //lowest cell, and its EXIT: the cell its throughflow leaves by. label[i] is the pond's index.
  function _throughPonds(g, F0, Q, down, body, w, h, minDepthN, minQ){
    var n = w * h, label = new Int32Array(n).fill(-1), list = [], queue = new Int32Array(n);
    for(var s = 0; s < n; s++){
      if(label[s] >= 0 || body[s] !== -1 || F0[s] - g[s] <= minDepthN || Q[s] < minQ) continue;
      var id = list.length, head = 0, tail = 0, low = s, exit = -1, byBody = false;
      queue[tail++] = s; label[s] = id;
      while(head < tail){
        var c = queue[head++], cx = c % w, cy = (c - cx) / w;
        if(g[c] < g[low]) low = c;
        for(var k = 0; k < 8; k++){
          var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          if(body[j] >= 0) byBody = true;
          if(label[j] >= 0 || body[j] !== -1 || F0[j] - g[j] <= minDepthN) continue;
          label[j] = id; queue[tail++] = j;
        }
      }
      var cells = Array.prototype.slice.call(queue, 0, tail);
      for(var ci = 0; ci < tail; ci++){
        var e = cells[ci], d = down[e];
        if(d >= 0 && label[d] !== id && (exit < 0 || Q[e] > Q[exit])) exit = e;
      }
      //A hollow against the sea or a placed lake is that body's shore, not a pond of its own.
      list.push({ id: id, cells: cells, low: low, level: F0[s], exit: byBody ? -1 : exit });
    }
    return { label: label, list: list };
  }

  //SPILL FORKS (run() stage 4b). D8 gives a pond exactly one way out, its lowest notch, however
  //close a second one is: a pond at the foot of a fall poured all of it down one canyon with the
  //other notch 1.2 m higher (sunken-shores, 2026-10-25). Here each pond's water is raised by
  //spillForkRiseM (or its weir head, if more); a notch that raised water would reach, draining
  //somewhere its main outlet does not, becomes a second outlet. The share is a weir's, ∝ (raised
  //level − sill)^1.5 against the main notch's rise^1.5. Its water climbs the lowest path from
  //the pond over that notch (the cells are re-pointed along it), so the carve cuts the notch down
  //to the pond's level and the re-solve finds both outlets open.
  //
  //The re-solve on carved ground would weigh notches the carve has made nearly level and give a
  //different split than the carve was cut for, so a carve's forks are REPLAYED (`forksIn`, from
  //run()'s opts.spillForks) instead: the same pond (by its lowest cell), the same path, the same
  //share. Returns the forks applied, in grid cells: { seed:[x,y], chain:[[x,y]…], share, level }.
  //Mutates down/down2/frac2; the caller re-orders and re-accumulates.
  function _spillForks(forksIn, g, F0, Q, down, down2, frac2, body, dryMask, w, h, P, minDepthN, spacing, vScale, areaC, skipSeed){
    var n = w * h, out = [];
    var ponds = _throughPonds(g, F0, Q, down, body, w, h, minDepthN, P.minRiverDischarge);
    //(skipSeed: the [x, y] of a pond that gets no fork, see run()'s cycle fallback)
    if(skipSeed) ponds.list.forEach(function(p0){ if(p0.low === skipSeed[1] * w + skipSeed[0]) p0.exit = -1; });
    if(!ponds.list.length) return out;
    var lab = ponds.label;
    var used = new Uint8Array(n);                //cells on a fork's re-pointed path
    var isSplit = new Uint8Array(n);             //cells a fork splits from (a path never re-points them)
    var mark = new Int32Array(n).fill(-1);       //per-pond search stamp
    var onWay = new Int32Array(n).fill(-1);      //a pond's ways out below it: main outlet + forks
    var wayOf = new Int32Array(n);               //...which of them (0 = the main outlet)
    var ways = [];                               //...as paths, for apart()
    var CAP = 20000;
    var addWay = function(pd, from){
      var list = [];
      for(var c = from, st = 0; c >= 0 && body[c] < 0 && st < CAP; c = down[c], st++){ onWay[c] = pd.id; wayOf[c] = ways.length; list.push(c); }
      ways.push(list);
    };
    var startPond = function(pd){ ways.length = 0; addWay(pd, pd.exit >= 0 ? down[pd.exit] : -1); };
    //The descent from c ends clear of the pond, its split cells, its ways out and every fork path.
    //Detection only: on the carved ground a replayed fork's way may rejoin the main one further
    //down (a braid), and only a loop is wrong.
    var leaves = function(c, pd, split){
      for(var st = 0; st < CAP; st++){
        if(c < 0 || body[c] >= 0) return true;    //the sea or a placed lake: an ending of its own
        if(lab[c] === pd.id || c === pd.exit || c === split || onWay[c] === pd.id || used[c]) return false;
        c = down[c];
      }
      return false;
    };
    //...and no route from it, down either edge of any fork already made, comes back to the pond:
    //two ponds whose forks drain into each other would make the graph a loop.
    var seenL = new Int32Array(n), stampL = 0;
    var loops = function(c0, pd, split, chain){
      stampL++;
      for(var a = 0; a < chain.length; a++) seenL[chain[a]] = -stampL;
      var stack = [down[c0], down2[c0]], steps = 0;     //c0: the crest, both its edges
      while(stack.length){
        var c = stack.pop();
        //(THROUGH lakes: their water leaves by an outlet. Stopping at one passed a fork that ran into
        //the crater lake above its own pond, and the loop it closed dropped every fork of the world:
        //sunken-shores, 2026-12-17)
        if(c < 0 || seenL[c] === stampL) continue;
        if(seenL[c] === -stampL || lab[c] === pd.id || c === pd.exit || c === split) return true;
        if(++steps > 400000) return true;
        seenL[c] = stampL;
        stack.push(down[c]);
        if(down2[c] >= 0) stack.push(down2[c]);
      }
      return false;
    };
    //Re-point `chain` (pond side first, crest last) and send `frac` of what reaches `split` up it.
    //`full` is the whole path from the pond, `chain` its cells from `start` on (the rest of it
    //shares another fork's path, and splits from it at `split`).
    var apply = function(pd, chain, share, frac, split, k, full, start){
      if(split < 0 || isSplit[split] || !chain.length || !(frac > 0 && frac < 1)) return false;
      for(var a = 0; a < chain.length; a++){
        var ca = chain[a];
        if(used[ca] || isSplit[ca] || body[ca] !== -1 || lab[ca] === pd.id || ca === pd.exit || ca === split || onWay[ca] === pd.id) return false;
      }
      var crest = chain[chain.length - 1];
      for(a = 0; a < chain.length; a++) used[chain[a]] = 1;
      //The crest is the notch: everything that reaches it goes over. A natural split of its own on
      //a flat sill sent part back down the path, a loop, and the fork was lost (sunken-shores
      //site 1, 516.75,359.75, 2026-10-25).
      var crest2 = down2[crest];
      if(crest2 >= 0 && (used[crest2] || lab[crest2] === pd.id || crest2 === split)) down2[crest] = -1;
      if((!forksIn && !leaves(down[crest], pd, split)) || loops(crest, pd, split, chain)){
        for(a = 0; a < chain.length; a++) used[chain[a]] = 0;
        down2[crest] = crest2;
        return false;
      }
      for(a = 0; a < chain.length - 1; a++){ down[chain[a]] = chain[a + 1]; down2[chain[a]] = -1; }
      down2[split] = chain[0]; frac2[split] = frac; isSplit[split] = 1;
      addWay(pd, down[crest]);
      var mainHead = (ways[0] || []).slice(0, 4 * apartN), tail = [];
      for(var ct = down[crest]; ct >= 0 && body[ct] < 0 && tail.length < 4 * apartN; ct = down[ct]) tail.push(ct);
      var xy = function(c){ return [c % w, (c - c % w) / w]; };
      out.push({ seed: xy(pd.low), level: pd.level, share: share, k: k, start: start,
                 chain: full.map(xy), main: mainHead.map(xy), tail: tail.map(xy) });
      return true;
    };
    //Lay one fork of a pond. Its path leaves the pond along an earlier fork's (the same search
    //tree) as far as they agree, and splits from that one where they part: a tree, not two paths
    //fighting over the same cells. Otherwise it splits from the main outlet, the next one along.
    //`st` = { applied: [{full, share, through, split, left}], left, mains } per pond.
    var place = function(pd, full, share, kk, st){
      var par0 = null, pi = -1;
      for(var a = 0; a < st.applied.length; a++){
        var A = st.applied[a].full, i = -1;
        while(i + 1 < A.length && i + 1 < full.length && A[i + 1] === full[i + 1]) i++;
        if(i > pi){ pi = i; par0 = st.applied[a]; }
      }
      if(par0){
        if(pi + 1 >= full.length) return false;
        var X = full[pi], fr2 = (par0.through + share) / par0.left;
        if(!(fr2 < 1)) return false;
        if(!apply(pd, full.slice(pi + 1), share, share / (par0.through + share), X, kk, full, pi + 1)) return false;
        par0.through += share; frac2[par0.split] = fr2; st.left -= share;
        st.applied.push({ full: full, share: share, through: share, split: X, left: par0.through });
        return true;
      }
      var split = splitAt(pd, st.mains);
      if(!(share / st.left < 1)) return false;
      if(!apply(pd, full, share, share / st.left, split, kk, full, 0)) return false;
      st.applied.push({ full: full, share: share, through: share, split: split, left: st.left });
      st.left -= share; st.mains++;
      return true;
    };
    //The k-th fork of a pond splits off what is left after the ones before it: the first at the
    //pond's exit, the next one cell down its outlet, and so on.
    var splitAt = function(pd, k){
      var c = pd.exit;
      for(var s = 0; s < k && c >= 0; s++) c = down[c];
      return c;
    };
    //Two ways out, not one lip: they reach the sea or a lake spillForkMouthsApartM apart, and
    //spillForkApartM down the new way the ground between it and the nearest point of each way
    //already out rises spillForkRidgeM above both. D8 on a smooth slope
    //sends the cell beside a spill straight down beside the creek for ever, and a broad lip read
    //as two outlets split one creek in half.
    var apartN = Math.max(2, Math.round(P.spillForkApartM / spacing));
    //Where the descent from c meets the sea or a lake (-1: none, or it crosses a painted Dry Zone,
    //which no fork may: a hollow kept dry holds no pond, so the creek ran down into it and
    //climbed out the far side, sunken-shores 383,311).
    var mouthOf = function(c){
      for(var st = 0; st < CAP && c >= 0; st++){
        if(body[c] >= 0) return c;
        if(dryMask && dryMask[c]) return -2;
        c = down[c];
      }
      return -1;
    };
    var mouthN = P.spillForkMouthsApartM / spacing;
    var apart = function(c){
      var mc = mouthOf(c);
      if(mc === -2) return false;
      for(var wm = 0; mc >= 0 && wm < ways.length; wm++){
        var Lw = ways[wm], me = Lw.length ? down[Lw[Lw.length - 1]] : -1;
        if(me >= 0 && body[me] >= 0 && Math.hypot(mc % w - me % w, (mc - mc % w) / w - (me - me % w) / w) < mouthN) return false;
      }
      var a = c;
      for(var st = 0; st < apartN && down[a] >= 0; st++) a = down[a];
      var ax = a % w, ay = (a - ax) / w;
      for(var wi = 0; wi < ways.length; wi++){
        var L = ways[wi], bB = -1, bD = Infinity;
        for(var m = 0; m < L.length && m < 4 * apartN; m++){
          var bx = L[m] % w, by = (L[m] - bx) / w, dd = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
          if(dd < bD){ bD = dd; bB = L[m]; }
        }
        if(bB < 0) continue;
        var bx2 = bB % w, by2 = (bB - bx2) / w, steps = Math.max(Math.abs(bx2 - ax), Math.abs(by2 - ay)), ridge = -Infinity;
        for(var t = 1; t < steps; t++){
          var sx = Math.round(ax + (bx2 - ax) * t / steps), sy = Math.round(ay + (by2 - ay) * t / steps);
          if(g[sy * w + sx] > ridge) ridge = g[sy * w + sx];
        }
        if(!(ridge - Math.max(g[a], g[bB]) >= P.spillForkRidgeM / vScale)) return false;
      }
      return true;
    };

    //Replay only: the carve cuts a fork's path from the pond's level, often lower than the main
    //outlet's own notch, so on the carved ground the pond pours out down the FORK and the main
    //way runs dry. Steer the pond back out its recorded main way: through its own cells (each
    //step to a neighbour) to the one beside that way's first cell, and along it.
    var steerMain = function(pd, rec){
      var mc = [], q;
      for(q = 0; q < rec.length; q++){
        var cm = rec[q][1] * w + rec[q][0];
        if(!mc.length && lab[cm] === pd.id) continue;
        if(lab[cm] === pd.id || body[cm] !== -1) break;
        mc.push(cm);
      }
      if(!mc.length || pd.exit < 0 || down[pd.exit] === mc[0]) return;
      //the pond cell next to mc[0] nearest the exit, through the pond
      var prev = new Map(), queue = [pd.exit], at = -1, m0x = mc[0] % w, m0y = (mc[0] - m0x) / w;
      prev.set(pd.exit, -1);
      for(var qh = 0; qh < queue.length && at < 0; qh++){
        var c = queue[qh], cx = c % w, cy = (c - cx) / w;
        if(Math.abs(cx - m0x) <= 1 && Math.abs(cy - m0y) <= 1){ at = c; break; }
        for(var kq = 0; kq < 8; kq++){
          var nx = cx + _NB[kq][0], ny = cy + _NB[kq][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          if(lab[j] !== pd.id || prev.has(j)) continue;
          prev.set(j, c); queue.push(j);
        }
      }
      if(at < 0) return;
      var path = [];
      for(var pc = at; pc >= 0; pc = prev.get(pc)) path.push(pc);
      path.reverse();                                       //exit … at
      var bak = path.map(function(c){ return [c, down[c], down2[c]]; }).concat(mc.map(function(c){ return [c, down[c], down2[c]]; }));
      for(q = 0; q < path.length - 1; q++){ down[path[q]] = path[q + 1]; down2[path[q]] = -1; }
      down[at] = mc[0]; down2[at] = -1;
      for(q = 0; q < mc.length - 1; q++){ down[mc[q]] = mc[q + 1]; down2[mc[q]] = -1; }
      //...unless that loops back into the pond
      var seen = new Set(), stack = [mc[mc.length - 1]], bad = false;
      for(var it = 0; stack.length && it < 400000 && !bad; it++){
        var cs = stack.pop();
        if(cs < 0 || body[cs] >= 0 || seen.has(cs)) continue;
        if(lab[cs] === pd.id) bad = true;
        seen.add(cs);
        if(cs !== mc[mc.length - 1] && mc.indexOf(cs) >= 0) bad = true;
        stack.push(down[cs]); if(down2[cs] >= 0) stack.push(down2[cs]);
      }
      if(bad){ bak.forEach(function(b){ down[b[0]] = b[1]; down2[b[0]] = b[2]; }); return; }
      pd.exit = at;
    };

    //Replay only: the cells from the pond to c0 (pond side first, c0 left out; [] when c0 is beside
    //it or none is found), fewest steps over ground no higher than the pond's level or c0's plus
    //a margin, the lowest margin that gets there, within 20 m.
    var leadInN = Math.ceil(20 / spacing);
    var leadIn = function(pd, c0){
      var x0 = c0 % w, y0 = (c0 - x0) / w;
      var nearPond = function(c){
        var cx = c % w, cy = (c - cx) / w;
        for(var k = 0; k < 8; k++){
          var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
          if(nx >= 0 && nx < w && ny >= 0 && ny < h && lab[ny * w + nx] === pd.id) return true;
        }
        return false;
      };
      if(nearPond(c0)) return [];
      var base = Math.max(pd.level, g[c0]);
      for(var mi = 0; mi < 4; mi++){
        var lim = base + [0.1, 0.25, 0.5, 1][mi] / vScale, prev = new Map([[c0, -1]]), queue = [c0], at = -1;
        for(var qh = 0; qh < queue.length && at < 0; qh++){
          var c = queue[qh], cx = c % w, cy = (c - cx) / w;
          for(var k = 0; k < 8; k++){
            var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
            if(nx < 0 || nx >= w || ny < 0 || ny >= h || Math.abs(nx - x0) > leadInN || Math.abs(ny - y0) > leadInN) continue;
            var j = ny * w + nx;
            if(prev.has(j) || body[j] !== -1 || lab[j] === pd.id || used[j] || isSplit[j] || onWay[j] === pd.id || g[j] > lim) continue;
            prev.set(j, c); queue.push(j);
            if(nearPond(j)){ at = j; break; }
          }
        }
        if(at < 0) continue;
        var path = [];
        for(var pc = at; pc !== c0; pc = prev.get(pc)) path.push(pc);
        return path;
      }
      return [];
    };

    if(forksIn){
      var bySeed = {};
      forksIn.slice().sort(function(p1, p2){ return (p1.k || 0) - (p2.k || 0); }).forEach(function(R){
        (bySeed[R.seed[0] + ',' + R.seed[1]] = bySeed[R.seed[0] + ',' + R.seed[1]] || []).push(R);
      });
      var fi = 0;
      for(var key in bySeed){
        var recs = bySeed[key], sx = recs[0].seed[0], sy = recs[0].seed[1], id = -1;
        for(var r = 0; r <= 3 && id < 0; r++){
          for(var yy = sy - r; yy <= sy + r && id < 0; yy++){
            for(var xx = sx - r; xx <= sx + r && id < 0; xx++){
              if(xx >= 0 && yy >= 0 && xx < w && yy < h && lab[yy * w + xx] >= 0) id = lab[yy * w + xx];
            }
          }
        }
        var pdR;
        //A pond that now runs on into a lake has no exit of its own (the carve flattened its outlet
        //down to the lake: sunken-shores site 1, 2026-10-25); split where its flow runs, as below.
        if(id >= 0 && ponds.list[id].exit < 0) id = -1;
        if(id >= 0) pdR = ponds.list[id];
        else {
          //The carve trenched the pond's outlet and drained it: split where its river now runs,
          //the strongest flow within 3 m of where the pond lay.
          var rS = Math.ceil(3 / spacing), bq = -1;
          for(var yq = Math.max(0, sy - rS); yq <= Math.min(h - 1, sy + rS); yq++){
            for(var xq = Math.max(0, sx - rS); xq <= Math.min(w - 1, sx + rS); xq++){
              var jq = yq * w + xq;
              if(body[jq] === -1 && down[jq] >= 0 && (bq < 0 || Q[jq] > Q[bq])) bq = jq;
            }
          }
          if(bq < 0 || Q[bq] < P.minRiverDischarge) continue;
          pdR = { id: -2 - (fi++), cells: [bq], low: sy * w + sx, level: recs[0].level, exit: bq };
        }
        if(id >= 0) steerMain(pdR, recs[0].main || []);
        startPond(pdR);
        var stR = { applied: [], left: 1, mains: 0 }, kk = 0;
        for(var ri = 0; ri < recs.length; ri++){
          var R = recs[ri], ch = [];
          //The recorded way: the path to its notch, then on down past it. The carve may have sunk
          //its start (or all of it, notch too) under the pond, or into its outlet: the fork leaves
          //from the last cell the pond now holds. Past the notch the carve left the path flat and
          //the flat can drain back toward the pond, so the way goes on as far as it takes for the
          //descent from its end to leave for good.
          var way = R.chain.concat(R.tail || []), nC = R.chain.length, q0 = 0, inCh = new Set();
          for(var q = 0; q < way.length; q++){
            var cq = way[q][1] * w + way[q][0];
            if(lab[cq] === pdR.id || cq === pdR.exit || onWay[cq] === pdR.id) q0 = q + 1;
          }
          var clean = function(c){
            for(var st2 = 0; st2 < CAP; st2++){
              if(c < 0 || body[c] >= 0) return true;
              if(inCh.has(c) || lab[c] === pdR.id) return false;
              c = down[c];
            }
            return false;
          };
          //...or the carve drained the pond (its main outlet cut down) and it no longer reaches the
          //way: lead the fork to it from the nearest pond cell over ground as low as will do. The
          //split sent the water straight to the way's first cell, and the cells between stood dry,
          //a pond ending short of the water it fed (sunken-shores 584,777, 2026-10-25).
          if(q0 === 0 && way.length && id >= 0){
            var lead = leadIn(pdR, way[0][1] * w + way[0][0]);
            for(q = 0; q < lead.length; q++){ ch.push(lead[q]); inCh.add(lead[q]); }
          }
          for(q = q0; q < way.length; q++){
            var cw = way[q][1] * w + way[q][0];
            if(q >= nC && ch.length && clean(down[ch[ch.length - 1]])) break;
            if(body[cw] !== -1 || used[cw] || inCh.has(cw)) break;
            ch.push(cw); inCh.add(cw);
          }
          if(ch.length && place(pdR, ch, R.share, kk, stR)) kk++;
        }
      }
      return out;
    }

    //Detection: minimax (lowest-pass) search out from each pond under its raised level.
    var pass = new Float32Array(n), par = new Int32Array(n), memo = new Int32Array(n), tag = 0;
    var heapC = [], heapV = [];
    var push = function(c, v){
      var i = heapC.length; heapC.push(c); heapV.push(v);
      while(i > 0){ var pp = (i - 1) >> 1; if(heapV[pp] <= heapV[i]) break;
        var tc = heapC[pp]; heapC[pp] = heapC[i]; heapC[i] = tc; var tv = heapV[pp]; heapV[pp] = heapV[i]; heapV[i] = tv; i = pp; }
    };
    var pop = function(){
      var c = heapC[0], lc = heapC.pop(), lv = heapV.pop();
      if(heapC.length){
        heapC[0] = lc; heapV[0] = lv;
        for(var i = 0; ;){ var l = 2 * i + 1, rr = l + 1, m = i;
          if(l < heapC.length && heapV[l] < heapV[m]) m = l;
          if(rr < heapC.length && heapV[rr] < heapV[m]) m = rr;
          if(m === i) break;
          var tc = heapC[m]; heapC[m] = heapC[i]; heapC[i] = tc; var tv = heapV[m]; heapV[m] = heapV[i]; heapV[i] = tv; i = m; }
      }
      return c;
    };
    for(var p = 0; p < ponds.list.length; p++){
      var pd = ponds.list[p];
      if(pd.exit < 0 || Q[pd.exit] < P.minRiverDischarge || down2[pd.exit] >= 0) continue;
      startPond(pd);
      var Qb = Q[pd.exit], bW = Math.max(1, P.widthK * Math.sqrt(Qb));
      var riseM = Math.max(P.spillForkRiseM, Math.pow(Qb / (1.7 * bW), 2 / 3));
      var top = pd.level + riseM / vScale;
      //Dijkstra on the pass height, through the pond's own catchment only (cells that drain back
      //into it). Cells come off the heap lowest pass first, so the first one that drains somewhere
      //else sits behind the lowest second notch; once taken, its way out counts as the pond's
      //too, and the search goes on for the next. Cells draining down a way out lie past its sill:
      //the search stops there. Never through another river: re-pointing its cells takes its water.
      var drainsTo = function(c0){                  //1 this pond, 2 elsewhere, 3 its main outlet, 4+k its k-th fork
        var walk = [], cw = c0, res = 1;
        for(var st = 0; st < CAP; st++){
          if(cw < 0 || body[cw] >= 0){ res = 2; break; }   //two ways into the sea are two ways
          if(lab[cw] === pd.id){ res = 1; break; }
          if(onWay[cw] === pd.id){ res = wayOf[cw] ? 3 + wayOf[cw] : 3; break; }
          if((memo[cw] & ~7) === tag){ res = memo[cw] & 7; break; }
          walk.push(cw); cw = down[cw];
        }
        for(var wk = 0; wk < walk.length; wk++) memo[walk[wk]] = tag | res;
        return res;
      };
      heapC.length = 0; heapV.length = 0;
      tag += 8;
      var found = [], visited = 0;
      for(var a = 0; a < pd.cells.length; a++){ var c0 = pd.cells[a]; mark[c0] = p; pass[c0] = pd.level; par[c0] = -1; push(c0, pd.level); }
      while(heapC.length && visited < P.spillForkMaxCells && found.length < P.spillForkMaxWays){
        var c = pop(), v = pass[c];
        if(lab[c] !== pd.id){
          visited++;
          var to = drainsTo(c);
          if(to === 2){
            if(!apart(c)) continue;
            found.push(c);
            var L = [], kW = ways.length;            //its way out, so the next one is apart from it
            ways.push(L);
            for(var cd = down[c], sd = 0; cd >= 0 && body[cd] < 0 && sd < CAP; cd = down[cd], sd++){ onWay[cd] = pd.id; wayOf[cd] = kW; L.push(cd); }
            onWay[c] = pd.id; wayOf[c] = kW;
            tag += 8;                               //what drained "elsewhere" may now drain down it
            continue;
          }
          if(to === 3 || Q[c] >= P.minRiverDischarge) continue;
          //Draining down a fork already found: still the pond's side of it while reached lower
          //than its notch (a trench past it, behind a higher hump, is a third way out).
          if(to >= 4 && !(v < pass[found[to - 4]])) continue;
        }
        var cx = c % w, cy = (c - cx) / w;
        for(var kN = 0; kN < 8; kN++){
          var nx = cx + _NB[kN][0], ny = cy + _NB[kN][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          if(mark[j] === p || g[j] >= top || body[j] !== -1 || used[j] || (dryMask && dryMask[j])) continue;
          mark[j] = p; pass[j] = Math.max(v, g[j]); par[j] = c; push(j, pass[j]);
        }
      }
      if(!found.length) continue;
      //Weir shares at the raised level: the main notch's rise^1.5 against each fork's head^1.5.
      var wts = [Math.pow(riseM, 1.5)], tot = wts[0];
      for(a = 0; a < found.length; a++){
        var head = riseM - (pass[found[a]] - pd.level) * vScale;
        wts.push(head > 0 ? Math.pow(head, 1.5) : 0); tot += wts[a + 1];
      }
      //Forget the search's ways out; apply() lays down the ones it keeps.
      for(a = 1; a < ways.length; a++) for(var wl2 = 0; wl2 < ways[a].length; wl2++) onWay[ways[a][wl2]] = -1;
      for(a = 0; a < found.length; a++) onWay[found[a]] = -1;
      ways.length = 1;
      var stD = { applied: [], left: 1, mains: 0 }, kk = 0;
      for(a = 0; a < found.length; a++){
        var share = wts[a + 1] / tot;
        if(share < P.spillForkMinShare) continue;
        if(share < P.spillForkShareFloor) share = Math.min(P.spillForkShareFloor, 0.45 / found.length);
        var chain = [];
        for(var cc = found[a]; cc >= 0 && lab[cc] !== pd.id; cc = par[cc]) chain.push(cc);
        chain.reverse();
        if(place(pd, chain, share, kk, stD)) kk++;
      }
    }
    return out;
  }

  //The lowest pass (normalized height) between cells a and b over ground g + delta, never through
  //`avoid` cells: Dijkstra on the highest cell along the way, at most maxCells settled. -Infinity
  //when b is not reached.
  function _minimaxPass(g, delta, a, b, avoid, w, h, maxCells){
    var best = new Map(), hc = [], hv = [], settled = 0;
    var push = function(c, v){
      var i = hc.length; hc.push(c); hv.push(v);
      while(i > 0){ var p = (i - 1) >> 1; if(hv[p] <= hv[i]) break;
        var tc = hc[p]; hc[p] = hc[i]; hc[i] = tc; var tv = hv[p]; hv[p] = hv[i]; hv[i] = tv; i = p; }
    };
    var popMin = function(){
      var c = hc[0], v = hv[0], lc = hc.pop(), lv = hv.pop();
      if(hc.length){
        hc[0] = lc; hv[0] = lv;
        for(var i = 0; ;){ var l = 2 * i + 1, r = l + 1, m = i;
          if(l < hc.length && hv[l] < hv[m]) m = l;
          if(r < hc.length && hv[r] < hv[m]) m = r;
          if(m === i) break;
          var tc = hc[m]; hc[m] = hc[i]; hc[i] = tc; var tv = hv[m]; hv[m] = hv[i]; hv[i] = tv; i = m; }
      }
      return [c, v];
    };
    best.set(a, g[a] + delta[a]); push(a, g[a] + delta[a]);
    while(hc.length && settled < maxCells){
      var t = popMin(), c = t[0], v = t[1];
      if(v > best.get(c)) continue;
      if(c === b) return v;
      settled++;
      var cx = c % w, cy = (c - cx) / w;
      for(var k = 0; k < 8; k++){
        var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        var j = ny * w + nx;
        if(avoid && avoid[j] && j !== b) continue;
        var nv = Math.max(v, g[j] + delta[j]);
        if(!best.has(j) || nv < best.get(j)){ best.set(j, nv); push(j, nv); }
      }
    }
    return -Infinity;
  }

  //Slide a lake seed downhill to the pit below it (steepest descent on GROUND, so it
  //stops in the local hollow — descending the filled surface would walk clean off the
  //map). "Fill the hollow you pointed into", not "flood from the rim cell you happened
  //to hit": a lake bit dropped on a rim or slope has its own ground as its spill, so
  //it claims nothing and reads as broken (browser round 4 — the crater-rim lake).
  function _descendToPit(g, w, h, seed, mask){
    var i = seed, guard = 4 * (w + h);
    while(guard-- > 0){
      var x = i % w, y = (i - x) / w;
      var best = -1, bestH = g[i];
      for(var k = 0; k < 8; k++){
        var nx = x + _NB[k][0], ny = y + _NB[k][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        var j = ny * w + nx;
        if(mask && mask[j]) continue;
        if(g[j] < bestH){ bestH = g[j]; best = j; }
      }
      if(best < 0) return i;
      i = best;
    }
    return i;
  }

  //Standing-water labels — the pressure-lake containment oracle. Every cell resolves
  //to either a PIT it drains into (id ≥ 0: water placed here can STAND — some closed
  //basin holds it) or AWAY (-1: descent runs off the map — water here FLOWS). A
  //pressure lake claims "ground under my surface that can stand", which ends exactly
  //at the crest lines where pouring starts: no glass walls, no drowned worlds, and a
  //submerged saddle into a CLOSED neighbour valley joins the lake while an OPEN one
  //becomes a pour edge. Pit floors = no strictly-lower neighbour AND the eps-0 fill
  //sits above ground; a dry PLATEAU has F0 == g, so it resolves along the routed
  //descent and drains away (round 7's flat lesson, from the other side). Descent
  //prefers the steepest strictly-lower ground neighbour; flats follow down[].
  //A pit floor must also sit at least pitMinN (normalized) under the fill: on sculpted, eroded
  //ground millimetre pits are everywhere, and counting them made nearly every cell "standing",
  //so a lake set over its rim flooded every valley below its level that touched it, down to
  //the sea (sunken-shores' 27 m crater lake: 36 000 m², 2026-10-24).
  function _standingLabels(g, F0, down, w, h, pitMinN){
    var n = w * h;
    var pitMin = pitMinN > 1e-9 ? pitMinN : 1e-9;
    var label = new Int32Array(n);
    var i, k;
    for(i = 0; i < n; i++) label[i] = -2;                  //-2 unresolved · -3 on path
    var stack = new Int32Array(n);
    function isFloor(c){
      if(F0[c] - g[c] <= pitMin) return false;
      var x = c % w, y = (c - x) / w, gc = g[c];
      for(var kk = 0; kk < 8; kk++){
        var nx = x + _NB[kk][0], ny = y + _NB[kk][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        if(g[ny * w + nx] < gc) return false;
      }
      return true;
    }
    //Pit-floor components first (BFS so a flat floor shares one id).
    var pits = 0;
    for(i = 0; i < n; i++){
      if(label[i] !== -2 || !isFloor(i)) continue;
      var id = pits++, head = 0, tail = 0;
      stack[tail++] = i; label[i] = id;
      while(head < tail){
        var c = stack[head++];
        var cx = c % w, cy = (c - cx) / w;
        for(k = 0; k < 8; k++){
          var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          if(label[j] !== -2 || !isFloor(j)) continue;
          label[j] = id; stack[tail++] = j;
        }
      }
    }
    //Everyone else chases downhill (memoized: each cell resolved once).
    for(i = 0; i < n; i++){
      if(label[i] !== -2) continue;
      var plen = 0, cur = i, res = -1, routed = false;
      for(;;){
        //Back on this walk = a dimple's routed step climbed into the cell we came from. That
        //is no loop to give up on when the cell sits under a fill (F0 > g): finish the walk on
        //down[] (acyclic), as long as it stays inside that hollow. Calling it
        //away made a 20 cm dimple on the crater's shelf (under the spill, shallower than
        //pitMin) the 27 m lake's lowest "pour", and its outlet ran straight back in and
        //was swallowed (sunken-shores, 2026-10-26).
        if(label[cur] === -3){
          if(!routed && !(F0[cur] > g[cur])){ res = -1; break; }   //a dry flat: away, as before
          routed = true;
          cur = down[cur];
          if(cur < 0 || !(F0[cur] > g[cur])){ res = -1; break; }   //routed out of the hollow
          continue;
        }
        if(label[cur] !== -2){ res = label[cur]; break; }
        label[cur] = -3; stack[plen++] = cur;
        if(routed){ cur = down[cur]; if(cur < 0 || !(F0[cur] > g[cur])){ res = -1; break; } continue; }
        var ccx = cur % w, ccy = (cur - ccx) / w;
        var best = -1, bestDrop = 0, gc2 = g[cur];
        for(k = 0; k < 8; k++){
          var nx2 = ccx + _NB[k][0], ny2 = ccy + _NB[k][1];
          if(nx2 < 0 || nx2 >= w || ny2 < 0 || ny2 >= h) continue;
          var j2 = ny2 * w + nx2;
          var drop = (gc2 - g[j2]) / _NB[k][2];
          if(drop > bestDrop){ bestDrop = drop; best = j2; }
        }
        if(best < 0) best = down[cur];                     //dry flat → routed descent
        if(best < 0){ res = -1; break; }                   //border → away
        cur = best;
      }
      for(k = 0; k < plen; k++) label[stack[k]] = res;
    }
    return label;
  }

  //Flood-claim a body: BFS from `seed` over UNCLAIMED cells with ground < level,
  //writing the surface into wl and the body id into body. The fill can't escape its
  //basin as long as level <= the basin's spill (the caller guarantees that via F).
  //`mask` (optional, Uint8) cells are unclaimable AND block the spread — a painted
  //strip across a bay mouth is a seawall: everything behind it stays dry (the Dry
  //Zone tool's whole point). Returns the claimed cell count.
  function _claimBody(g, w, h, seed, level, bodyId, wl, body, queue, mask){
    if(g[seed] >= level || body[seed] >= 0 || (mask && mask[seed])) return 0;
    var head = 0, tail = 0, count = 0;
    queue[tail++] = seed;
    body[seed] = bodyId; wl[seed] = level; count++;
    while(head < tail){
      var i = queue[head++];
      var cx = i % w, cy = (i - cx) / w;
      for(var k = 0; k < 8; k++){
        var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        var j = ny * w + nx;
        if(body[j] >= 0 || g[j] >= level || (mask && mask[j])) continue;
        body[j] = bodyId; wl[j] = level; count++;
        queue[tail++] = j;
      }
    }
    return count;
  }

  T.WaterSolve = {
    DEFAULTS: DEFAULTS,
    worldScale: worldScale,

    //run(opts) — the solve.
    //  opts.grid      Float32Array normalized heights 0..1, length w*h, row-major.
    //  opts.w/h       grid dimensions in cells.
    //  opts.geom      { spacingWorld, vScale } — meters per cell, meters of a full 0..1.
    //  opts.intents   { seaLevel:  normalized height or null,
    //                   lakes:   [{cx, cy, level, region?}] (cells + normalized height;
    //                            region = optional Uint8Array w·h authored lake PAINT —
    //                            the region is the authority: water exists only inside
    //                            it, paint-edge crossings below the level pour weirs.
    //                            Unpainted lakes keep pressure/contained behaviour.),
    //                   sources: [{cx, cy, discharge}]      (m³/s),
    //                   sinks:   [{cx, cy, radiusM, absorb}] (absorb 0..1),
    //                   dryMask: Uint8Array w·h or null    (1 = NO STANDING WATER here:
    //                              ocean, lakes and auto-lakes all refuse these cells,
    //                              and the mask blocks the claims' SPREAD too — a strip
    //                              across a bay mouth dries the bay, a strip through a
    //                              lake lobe is a painted shoreline. FLOWING water still
    //                              routes/stamps through: cut a lake and the pours from
    //                              its real crests run through the cut as rivers. The
    //                              legacy key `oceanMask` is accepted as an alias.) }
    //  opts.params    overrides for DEFAULTS (optional).
    //  opts.onProgress fn(fraction0to1, phaseLabel) (optional).
    //Returns {
    //  level     Float32Array — normalized water-surface height; -1 where dry.
    //  depth     Float32Array — meters of water; 0 where dry (the coverage mask).
    //  velX/velZ Float32Array — m/s, world axes; exactly 0 in ponds and oceans.
    //  energy    Float32Array — 0..1 Froude-derived turbulence (backend cross-fade field).
    //  type      Uint8Array   — waterTypes index seed (Look layer paints over).
    //  discharge Float32Array — m³/s routed through each cell (analysis byproduct).
    //  oceanDry  Uint8Array|null — 1 where ground < seaLevel but NOT ocean (Dry Zones,
    //            dammed bays, sub-sea lakes/rivers); null without a sea level.
    //  bodies    [{ kind:'ocean'|'lake', level, cells, areaM2, outletM3s?, auto? }]
    //  waterfalls[{ cx0,cy0,h0, cx1,cy1,h1, widthM, dischargeM3s, dropM }] (cells + normalized h)
    //  stats     { wetCells, riverCells, maxDischarge } }
    //The caller's grid is never mutated. The solve does not modify terrain: carveChannels
    //(below) derives the channel bed from a solve, and the editor lands it as a generated
    //"Channels" terrain layer before solving again.
    run: function(opts){
      opts = opts || {};
      var w = opts.w | 0, h = opts.h | 0, g = opts.grid, gIn = opts.grid;   //g: breached below
      if(!g || !w || !h || g.length < w * h){
        throw new Error('[WaterSolve] opts.grid + opts.w + opts.h are required (grid length must be w*h)');
      }
      var geom = opts.geom || {};
      var spacing = geom.spacingWorld || 1, vScale = geom.vScale || 1;
      if(vScale <= 1e-6) vScale = 1;
      var P = _mergeParams(opts.params, geom);
      var intents = opts.intents || {};
      var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
      var n = w * h, i, k, x, y;

      var cellAreaM2 = spacing * spacing;
      var minDepthN = P.minLakeDepthM / vScale;

      //--- 0. dams -----------------------------------------------------------------
      //Small closed hollows on the way down are cut through, not filled (see _breachDams). The
      //rest of the solve runs on the breached ground: it IS the ground the water finds, and the
      //carve then trenches the terrain along the route through each cut.
      var breachStats = null;
      if(P.breachDams){
        var keepB = new Uint8Array(n), lkB = intents.lakes || [], dmB = intents.dryMask || intents.oceanMask;
        for(k = 0; k < lkB.length; k++){
          var kc = _cellIndex(lkB[k].cx, lkB[k].cy, w, h);
          if(kc >= 0) keepB[kc] = 1;
          if(lkB[k].region && lkB[k].region.length >= n) for(i = 0; i < n; i++) if(lkB[k].region[i]) keepB[i] = 1;
        }
        if(dmB && dmB.length >= n) for(i = 0; i < n; i++) if(dmB[i]) keepB[i] = 1;
        //...nor a carved fall's plunge pool: a low fall's pool is a shallow hollow by design
        var fsB = opts.fallSites || [];
        for(k = 0; k < fsB.length; k++){
          var pB = fsB[k] && fsB[k].pool;
          if(!pB || !(pB.radius > 0)) continue;
          var rB = Math.ceil(pB.radius / spacing) + 1, pxB = Math.round(pB.x), pyB = Math.round(pB.y);
          for(y = Math.max(0, pyB - rB); y <= Math.min(h - 1, pyB + rB); y++){
            for(x = Math.max(0, pxB - rB); x <= Math.min(w - 1, pxB + rB); x++){
              if((x - pB.x) * (x - pB.x) + (y - pB.y) * (y - pB.y) <= rB * rB) keepB[y * w + x] = 1;
            }
          }
        }
        breachStats = _breachDams(g, w, h, {
          keep: keepB, seaLevelN: (intents.seaLevel != null) ? +intents.seaLevel : null,
          minDepthN: P.breachMinDepthM / vScale, maxDepthN: P.breachMaxDepthM / vScale, maxCutN: P.breachMaxCutM / vScale,
          maxLengthCells: Math.max(1, Math.round(P.breachMaxLengthM / spacing)) });
        g = breachStats.g;
      }

      //--- 1. fill + route --------------------------------------------------------
      //Two fills: F (eps-graded) routes flow; F0 (eps-0, exact ground heights) is the
      //spill oracle lakes are claimed against — see _priorityFlood's header.
      if(onProgress) onProgress(0.02, 'flood');
      var F = _priorityFlood(g, w, h, 1e-6);
      var F0 = _priorityFlood(g, w, h, 0);
      if(onProgress) onProgress(0.18, 'routing');
      var route = _routeFlow(F, w, h, P.routeWander, g, P.forkMinShare,
                             Math.tan(P.waterfallSlopeDeg * DEG2RAD) * spacing / vScale);
      var down = route.down, order = route.order, down2 = route.down2, frac2 = route.frac2;

      //--- 2. discharge injection + absorption ------------------------------------
      if(onProgress) onProgress(0.3, 'discharge');
      var R = new Float32Array(n);          //injected m³/s per cell
      var keep = new Float32Array(n);       //per-cell pass-through after sinks
      for(i = 0; i < n; i++) keep[i] = 1;

      if(P.rainRunoffPerKm2 > 0){
        var rainPerCell = P.rainRunoffPerKm2 * cellAreaM2 / 1e6;
        for(i = 0; i < n; i++) R[i] += rainPerCell;
      }
      //Sources are COLLECTED here but injected after body claiming — a source dropped
      //INSIDE a lake needs the bodies to exist so it can be siphoned over the rim
      //(see stage 3½).
      var sources = intents.sources || [];
      var srcList = [];
      for(k = 0; k < sources.length; k++){
        var so = sources[k];
        var sc = _cellIndex(so.cx, so.cy, w, h);
        if(sc >= 0) srcList.push({ cell: sc, q: Math.max(0, +so.discharge || 0) });
      }
      var sinks = intents.sinks || [];
      for(k = 0; k < sinks.length; k++){
        var sk = sinks[k];
        var scx = Math.round(sk.cx), scy = Math.round(sk.cy);
        var rC = Math.max(0, (+sk.radiusM || 0) / spacing);
        var absorb = Math.min(1, Math.max(0, +sk.absorb || 0));
        var r0 = Math.max(0, Math.ceil(rC));
        for(y = scy - r0; y <= scy + r0; y++){
          if(y < 0 || y >= h) continue;
          for(x = scx - r0; x <= scx + r0; x++){
            if(x < 0 || x >= w) continue;
            var dx = x - scx, dy = y - scy;
            if(dx * dx + dy * dy > rC * rC && !(dx === 0 && dy === 0)) continue;
            keep[y * w + x] *= (1 - absorb);
          }
        }
      }
      //Soft downstream decay: the "accidental overflow gets absorbed a bit" clause.
      //Applied per cell traversal, so long rivers thin out unless replenished.
      var decayOrtho = Math.max(0, 1 - P.riverAbsorbPerKm * spacing / 1000);

      //--- 3. bodies: ocean, user lakes, (later) auto-lakes ------------------------
      if(onProgress) onProgress(0.38, 'bodies');
      var wl = new Float32Array(n);          //normalized surface; -1 = dry
      for(i = 0; i < n; i++) wl[i] = -1;
      var body = new Int32Array(n);          //body id per cell; -1 = none
      for(i = 0; i < n; i++) body[i] = -1;
      var bodies = [];
      var queue = new Uint32Array(n);

      //Ocean: flood inward from every border cell below sea level. Multiple disconnected
      //coasts share one body — they're the same sea. The Dry Zone mask makes cells
      //unclaimable and dams the spread (see _claimBody).
      var seaLevel = (intents.seaLevel != null) ? +intents.seaLevel : null;
      var dryMaskIn = intents.dryMask || intents.oceanMask;
      var dryMask = dryMaskIn && dryMaskIn.length >= n ? dryMaskIn : null;
      if(seaLevel != null){
        var ocean = { kind: 'ocean', level: seaLevel, cells: 0, areaM2: 0 };
        var oceanId = bodies.length; bodies.push(ocean);
        for(x = 0; x < w; x++){
          ocean.cells += _claimBody(g, w, h, x, seaLevel, oceanId, wl, body, queue, dryMask);
          ocean.cells += _claimBody(g, w, h, (h - 1) * w + x, seaLevel, oceanId, wl, body, queue, dryMask);
        }
        for(y = 1; y < h - 1; y++){
          ocean.cells += _claimBody(g, w, h, y * w, seaLevel, oceanId, wl, body, queue, dryMask);
          ocean.cells += _claimBody(g, w, h, y * w + w - 1, seaLevel, oceanId, wl, body, queue, dryMask);
        }
        ocean.areaM2 = ocean.cells * cellAreaM2;
        if(!ocean.cells) bodies.pop();       //sea level below all border terrain → no ocean
      }

      //User lakes, highest level first so an upper lake can't be swallowed by a lower
      //neighbour's fill.
      //
      //PRESSURE LAKES (round 9 — Dante: "water is this high! And the pressure it
      //creates tells us the volume leaving on any edge below the lake level"): the
      //surface stands at the REQUESTED level, full stop. Containment isn't the lowest
      //rim — it's the standing labels: the claim floods ground under the surface that
      //drains to SOME pit (still water can exist there) and stops exactly where
      //descent runs off the map — the crest lines. Every blocked crossing below the
      //surface is a POUR EDGE: the lake pours ONE weir at max head total
      //(q ≈ 1.7·L·H^1.5, head capped), split ∝ head^1.5 across up to maxLakeOutlets
      //lowest crests spaced outletSepM apart — raise the slider, every mouth widens.
      //An under-rim ask degenerates to the classic contained fill (float-exact against
      //F0 — the round-7 leak lesson). Submerged saddles cascade correctly: a CLOSED
      //neighbour valley below the surface joins the lake; an OPEN one becomes a pour.
      var lakes = (intents.lakes || []).slice().sort(function(a, b){ return b.level - a.level; });
      var labels = null;

      //Shared pour → outlet machinery (pressure AND painted lakes): one weir at the
      //deepest head total (max of floor / area term / q ≈ 1.7·L·H^1.5, head capped),
      //split ∝ head^1.5 across up to maxLakeOutlets lowest crests outletSepM apart.
      var lakePours = [];
      function _pourOutlets(pourList, lakeBody2, reqLevel2){
        pourList.sort(function(a, b){ return a.crest - b.crest; });
        var sepC = Math.max(1, Math.round(P.outletSepM / spacing));
        var picks = [];
        for(var pi = 0; pi < pourList.length && picks.length < P.maxLakeOutlets; pi++){
          var cand = pourList[pi], px2 = cand.cell % w, py2 = (cand.cell - px2) / w, okSep = true;
          for(var ps = 0; ps < picks.length; ps++){
            var qx2 = picks[ps].cell % w, qy2 = (picks[ps].cell - qx2) / w;
            if(Math.max(Math.abs(px2 - qx2), Math.abs(py2 - qy2)) < sepC){ okSep = false; break; }
          }
          if(okSep) picks.push(cand);
        }
        var headMaxM = Math.min(P.weirHeadCapM, Math.max(0, (reqLevel2 - picks[0].crest) * vScale));
        var total = Math.max(P.outletFloorM3s,
                             P.outletPerKm2 * lakeBody2.areaM2 / 1e6,
                             1.7 * P.weirCrestM * Math.pow(headMaxM, 1.5));
        var wSum = 0, wts = [];
        for(pi = 0; pi < picks.length; pi++){
          var hM2 = Math.max(0.05, Math.min(P.weirHeadCapM, (reqLevel2 - picks[pi].crest) * vScale));
          var wt2 = Math.pow(hM2, 1.5); wts.push(wt2); wSum += wt2;
        }
        //A lake swallows what reaches it (stage 4), its own outlet too: a pour cell beside the
        //notch whose descent steps back through a lake cell lost the whole outlet one cell later.
        //Start the outlet where its descent leaves the lake for good.
        var outOfLake = function(c){
          var inside = false;
          for(var s2 = 0, c2 = c; s2 < w + h && c2 >= 0; s2++, c2 = down[c2]){
            if(body[c2] === lakeId) inside = true;
            else if(inside) return c2;
          }
          return c;
        };
        for(pi = 0; pi < picks.length; pi++){
          var pourC = outOfLake(picks[pi].cell);
          R[pourC] += total * (wts[pi] / wSum);
          lakePours.push({ cell: pourC, level: reqLevel2 });      //where the tongue starts (5)
        }
        lakeBody2.outletM3s = total;
        lakeBody2.outlets = picks.length;
      }
      for(k = 0; k < lakes.length; k++){
        var lk = lakes[k];
        var reqLevel = +lk.level;
        var lakeBody = { kind: 'lake', level: reqLevel, cells: 0, areaM2: 0, outletM3s: 0 };
        var lakeId = bodies.length;
        var pour = [];                       //{cell: outside cell, crest: lip height}
        //PAINTED LAKES (round 12 — "hand painting lakes isn't... bad"): lk.region
        //(Uint8Array w·h) is an AUTHORED region, and the region is the authority:
        //water exists ONLY inside the paint, so escape is impossible by construction
        //— no spills, no labels, no cleverness for terrain to outwit. The seed is the
        //region's lowest ground; every paint-edge crossing below the surface is a
        //pour edge feeding the shared weir machinery — "run the simulation to see how
        //much water they produce out that's part of an actual river flow".
        if(lk.region && lk.region.length >= n){
          var reg = _markerPatch(lk.region, w, h, _cellIndex(lk.cx, lk.cy, w, h));
          var rSeed = -1, rLow = Infinity;
          for(i = 0; i < n; i++){ if(reg[i] && g[i] < rLow && body[i] < 0){ rLow = g[i]; rSeed = i; } }
          if(rSeed >= 0 && reqLevel > g[rSeed] + minDepthN){
            var rHead = 0, rTail = 0;
            queue[rTail++] = rSeed; body[rSeed] = lakeId; wl[rSeed] = reqLevel; lakeBody.cells++;
            while(rHead < rTail){
              var ri = queue[rHead++];
              var rcx = ri % w, rcy = (ri - rcx) / w;
              for(var rk = 0; rk < 8; rk++){
                var rnx = rcx + _NB[rk][0], rny = rcy + _NB[rk][1];
                if(rnx < 0 || rnx >= w || rny < 0 || rny >= h) continue;
                var rj = rny * w + rnx;
                if(body[rj] >= 0 || g[rj] >= reqLevel) continue;
                if(!reg[rj]){
                  pour.push({ cell: rj, crest: g[rj] > g[ri] ? g[rj] : g[ri] });
                  continue;
                }
                body[rj] = lakeId; wl[rj] = reqLevel; lakeBody.cells++;
                queue[rTail++] = rj;
              }
            }
          }
          lakeBody.areaM2 = lakeBody.cells * cellAreaM2;
          if(pour.length && lk.pours) _pourOutlets(pour, lakeBody, reqLevel);
          if(lakeBody.cells || lakeBody.outletM3s) bodies.push(lakeBody);
          continue;
        }
        var seed = _cellIndex(lk.cx, lk.cy, w, h);
        if(seed < 0) continue;
        seed = _descendToPit(g, w, h, seed, dryMask);
        var spill = F0[seed];
        if(reqLevel <= spill){
          //Contained: the classic fill.
          if(reqLevel > g[seed] + minDepthN && body[seed] < 0){
            lakeBody.cells = _claimBody(g, w, h, seed, reqLevel, lakeId, wl, body, queue, dryMask);
          }
        } else if(body[seed] < 0 && reqLevel > g[seed] + minDepthN){
          if(!labels) labels = _standingLabels(g, F0, down, w, h, P.standingPitMinDepthM / vScale);
          //MIN LAKE WIDTH (lk.minWidthM, Dante 2026-10-24: "keep making lake before it decides to
          //create a river"): past a crest, where the water would flow, the lake still carries on
          //over ground a disc that wide fits (_wideEnough: an opening, so the arm reaches its own
          //banks) whose ground stays within lakeArmDropM of the crest it left by. The arm
          //fills a wide carved approach; where the channel narrows, or the ground drops away (a
          //lip), the lake ends and that is its pour edge. The drop cap is what keeps a wide path
          //running onto a cliff from flooding the valley below at the lake's level.
          var armMinC = (+lk.minWidthM > 0) ? 0.5 * (+lk.minWidthM) / spacing : 0;
          var armDropN = P.lakeArmDropM / vScale;
          var wide = armMinC > 0 ? _wideEnough(g, w, h, reqLevel, dryMask, armMinC, spill - armDropN) : null;
          var armCrest = armMinC > 0 ? new Float32Array(n).fill(NaN) : null;
          //Standing, for THIS lake: the cell drains to the lake's own pit, or sits under the same
          //fill (a submerged saddle into a closed neighbour), or in a basin whose own fill reaches
          //the surface. Any other pit spills lower than the lake, so the lake pours into it rather
          //than standing over it: after the carve the fall pools below the 27 m crater's notch made
          //the whole channel "standing" and the lake stood 20 m over the valley to the sea
          //(sunken-shores, 2026-10-26).
          var homePit = labels[seed];
          var standsHere = function(c){
            var lb = labels[c];
            return lb >= 0 && (lb === homePit || F0[c] === spill || F0[c] >= reqLevel);
          };
          var headQ = 0, tailQ = 0;
          queue[tailQ++] = seed; body[seed] = lakeId; wl[seed] = reqLevel; lakeBody.cells++;
          while(headQ < tailQ){
            var ci = queue[headQ++];
            var ccx2 = ci % w, ccy2 = (ci - ccx2) / w;
            var ciArm = armCrest ? armCrest[ci] : NaN;
            for(var ck = 0; ck < 8; ck++){
              var cnx = ccx2 + _NB[ck][0], cny = ccy2 + _NB[ck][1];
              if(cnx < 0 || cnx >= w || cny < 0 || cny >= h) continue;
              var cj = cny * w + cnx;
              if(body[cj] >= 0 || g[cj] >= reqLevel) continue;
              if(dryMask && dryMask[cj]) continue;   //painted shoreline: not lake, not a pour — flow may still cross
              //From an ARM cell everything is arm: a hollow beside it is no fresh start for the
              //drop cap (one did, and the arm hopped down a valley pit by pit to the sea).
              if(!standsHere(cj) || ciArm === ciArm){
                //Water would FLOW here, not stand — a pour edge at this crest, unless the lake
                //carries on as a wide arm.
                var crestJ = ciArm === ciArm ? ciArm : (g[cj] > g[ci] ? g[cj] : g[ci]);
                if(wide && wide[cj] && g[cj] >= crestJ - armDropN){
                  armCrest[cj] = crestJ;
                  body[cj] = lakeId; wl[cj] = reqLevel; lakeBody.cells++;
                  queue[tailQ++] = cj;
                  continue;
                }
                pour.push({ cell: cj, crest: crestJ });
                continue;
              }
              body[cj] = lakeId; wl[cj] = reqLevel; lakeBody.cells++;
              queue[tailQ++] = cj;
            }
          }
        }
        lakeBody.areaM2 = lakeBody.cells * cellAreaM2;
        if(!lk.pours){
          //A quiet lake: it stands at its level and sends nothing on.
        } else if(pour.length){
          _pourOutlets(pour, lakeBody, reqLevel);
        } else if(reqLevel > spill && !lakeBody.cells){
          //Lake bit on an open slope: nothing can stand, but it still starts a stream.
          lakeBody.outletM3s = P.outletFloorM3s;
          R[seed] += lakeBody.outletM3s;
        }
        if(lakeBody.cells || lakeBody.outletM3s) bodies.push(lakeBody);
      }

      //--- 3½. inject sources (siphoning lake-dropped ones over the rim) -----------
      //D8 gives a body exactly ONE exit, so a source dropped inside a lake would swim
      //across and leave by the same spill as the lake's own outlet. But an author who
      //drops a spring at the lake's south edge MEANS "a second river leaves here" —
      //so walk outward from the source, away from the body's centre, until we've left
      //the body and the ground stops rising (crested the rim), and pour there. A
      //magical siphon — the same magic sources already are. A walk that never crests
      //(map edge) falls back to the original cell.
      var cenX = null, cenY = null;
      for(k = 0; k < srcList.length; k++){
        var s = srcList[k];
        var b0 = body[s.cell];
        if(b0 >= 0 && bodies[b0] && bodies[b0].kind === 'lake'){
          if(cenX === null){
            cenX = new Float64Array(bodies.length); cenY = new Float64Array(bodies.length);
            var cenN = new Float64Array(bodies.length);
            for(i = 0; i < n; i++){
              if(body[i] < 0) continue;
              cenX[body[i]] += i % w; cenY[body[i]] += (i - i % w) / w; cenN[body[i]]++;
            }
            for(i = 0; i < bodies.length; i++){ if(cenN[i]){ cenX[i] /= cenN[i]; cenY[i] /= cenN[i]; } }
          }
          var sx0 = s.cell % w, sy0 = (s.cell - sx0) / w;
          var dirX0 = sx0 - cenX[b0], dirY0 = sy0 - cenY[b0];
          var dLen = Math.sqrt(dirX0 * dirX0 + dirY0 * dirY0);
          if(dLen < 0.5){ dirX0 = 1; dirY0 = 0; } else { dirX0 /= dLen; dirY0 /= dLen; }
          var prevG = g[s.cell], out = false;
          for(var st = 1; st < 2 * (w + h); st++){
            var wxC = Math.round(sx0 + dirX0 * st * 0.7), wyC = Math.round(sy0 + dirY0 * st * 0.7);
            if(wxC < 0 || wxC >= w || wyC < 0 || wyC >= h) break;
            var wc = wyC * w + wxC;
            if(body[wc] === b0){ prevG = g[wc]; continue; }
            //Outside the body: still climbing the rim → keep going; flat or falling →
            //we've crested, pour here.
            if(out && g[wc] <= prevG + 1e-7){ s.cell = wc; break; }
            out = true; prevG = g[wc];
          }
        }
        R[s.cell] += s.q;
      }

      //--- 4. discharge accumulation ----------------------------------------------
      if(onProgress) onProgress(0.48, 'accumulate');
      var Q;
      var accumulate = function(){
        Q = Float32Array.from(R);
        for(var ka = 0; ka < n; ka++){
          var ia = order[ka];
          var d = down[ia];
          if(d < 0 || Q[ia] <= 0) continue;
          //Ocean cells swallow whatever reaches them — the sea is the sink of sinks. A user
          //lake does too (Dante 2026-10-24, "it hits the lake, yay! That's a good ending
          //point"): routing on F would carry the inflow across the filled basin and out over
          //its spill, a second river beside the lake's own pours. A lake only sends water on
          //when it is asked to pour (lk.pours → _pourOutlets). Auto-lakes are not endings: a
          //sill pond in a canyon passes its creek through.
          if(body[ia] >= 0 && !bodies[body[ia]].auto){ continue; }
          var stepKeep = keep[ia] * decayOrtho;
          if(down2[ia] >= 0){
            Q[d] += Q[ia] * stepKeep * (1 - frac2[ia]);
            Q[down2[ia]] += Q[ia] * stepKeep * frac2[ia];
          } else {
            Q[d] += Q[ia] * stepKeep;
          }
        }
      };
      accumulate();

      //--- 4b. a pond that would also spill over a second notch splits (_spillForks) -------
      var forksIn = Array.isArray(opts.spillForks) ? opts.spillForks : null;
      var spillForks = [];
      if(forksIn ? forksIn.length : P.spillForkRiseM > 0){
        var dnBak = Int32Array.from(down), d2Bak = Int32Array.from(down2), f2Bak = Float32Array.from(frac2);
        var areaC = null;
        if(!forksIn){
          //Cells draining through each cell (single-path), for the valley test in _spillForks.
          areaC = new Float32Array(n).fill(1);
          for(var ka2 = 0; ka2 < n; ka2++){ var ia2 = order[ka2]; if(down[ia2] >= 0) areaC[down[ia2]] += areaC[ia2]; }
        }
        spillForks = _spillForks(forksIn, g, F0, Q, down, down2, frac2, body, dryMask, w, h, P, minDepthN, spacing, vScale, areaC);
        if(spillForks.length){
          var reOrder = _kahnOrder(down, down2, n);
          if(reOrder){ order = reOrder; accumulate(); }
          else {
            //Cannot happen by construction; never ship a cycle. Leave out the one pond whose fork
            //closes it, so one bad split does not cost the world all of them; failing that, all.
            var allForks = spillForks, okF = null;
            var restoreF = function(){ down.set(dnBak); down2.set(d2Bak); frac2.set(f2Bak); };
            for(var bf = 0; bf < allForks.length && !okF; bf++){
              restoreF();
              var keepF = _spillForks(forksIn, g, F0, Q, down, down2, frac2, body, dryMask, w, h, P, minDepthN, spacing, vScale, areaC, allForks[bf].seed);
              reOrder = keepF.length ? _kahnOrder(down, down2, n) : null;
              if(reOrder) okF = keepF;
            }
            if(okF){ spillForks = okF; order = reOrder; accumulate(); }
            else { restoreF(); spillForks = []; }
            console.warn('[WaterSolve] a spill fork made a cycle; ' + (allForks.length - spillForks.length) + ' of ' + allForks.length + ' dropped');
          }
        }
      }

      //A spill fork's path is its channel, never a pond: a hollow it crosses on its way to its notch
      //claimed as one stood the notch behind it uncut (the carve leaves lakes alone), and the water
      //climbed 1.7 m out of the pond to reach it (sunken-shores 520,358).
      var forkPath = null;
      if(spillForks.length){
        forkPath = new Uint8Array(n);
        for(k = 0; k < spillForks.length; k++){
          var fc = spillForks[k].chain;
          for(var fq = spillForks[k].start || 0; fq < fc.length; fq++) forkPath[fc[fq][1] * w + fc[fq][0]] = 1;
        }
      }

      //Auto-lakes: a routed river that crosses an unclaimed depression pools there in
      //steady state — fill the pond to its spill (wl = F0, the eps-0 filled surface:
      //exact ground-height spills, so a long river flat can't read as a phantom
      //mm-deep pond the way the eps-graded F does; routing still runs on F, so the
      //outlet keeps flowing). Detection is cheap: pond cells are exactly where F0
      //meaningfully exceeds ground; claim connected runs carrying real discharge.
      if(P.autoLakes){
        for(i = 0; i < n; i++){
          if(body[i] !== -1 || F0[i] - g[i] <= minDepthN || Q[i] < P.minRiverDischarge || (dryMask && dryMask[i]) || (forkPath && forkPath[i])) continue;
          //BFS this pond component: unclaimed cells with F0 > g (+depth floor), claiming
          //at each cell's own F0 (the pond surface is F0 by construction).
          var autoBody = { kind: 'lake', level: F0[i], cells: 0, areaM2: 0, auto: true };
          var autoId = bodies.length;
          var head = 0, tail = 0, nearBody = false, pondDeep = F0[i] - g[i];
          queue[tail++] = i; body[i] = autoId; wl[i] = F0[i]; autoBody.cells++;
          while(head < tail){
            var pi = queue[head++];
            var pcx = pi % w, pcy = (pi - pcx) / w;
            for(var pk = 0; pk < 8; pk++){
              var pnx = pcx + _NB[pk][0], pny = pcy + _NB[pk][1];
              if(pnx < 0 || pnx >= w || pny < 0 || pny >= h) continue;
              var pj = pny * w + pnx;
              if(body[pj] >= 0 && body[pj] !== autoId && bodies[body[pj]].kind === 'lake' && !bodies[body[pj]].auto) nearBody = true;
              if(body[pj] >= 0 || F0[pj] - g[pj] <= minDepthN || (dryMask && dryMask[pj]) || (forkPath && forkPath[pj])) continue;
              body[pj] = autoId; wl[pj] = F0[pj]; autoBody.cells++;
              if(F0[pj] - g[pj] > pondDeep) pondDeep = F0[pj] - g[pj];
              queue[tail++] = pj;
            }
          }
          //A POCKET IS NOT A LAKE. A hollow a creek runs through that is only a few river widths
          //across stood as its own still body: a straight-edged slab with no current in the middle
          //of the creek, the dark patches on checkerboard-islands (2026-12-17). Under
          //autoPondMinWidths x (the creek's width)² and shallower than autoPondMaxDepthM (a carved
          //channel's pockets; a real pond is deeper) it stays creek: unclaimed here, the river stamp
          //and the 5d hollow fill wet it at the creek's level, flowing.
          var tinyPond = P.autoPondMinWidths > 0 && pondDeep * vScale < P.autoPondMaxDepthM &&
                         autoBody.cells * cellAreaM2 < P.autoPondMinWidths * Math.pow(_riverWidthM(Q[i], P, spacing), 2);
          if(nearBody || tinyPond){
            //The rest of a user lake's basin: the ground between its surface
            //and the basin's spill. Claiming it at F0 stood a second, higher sheet against
            //the lake (the two-level lake). That ground drains INTO the body; it is shore.
            //Marked -2 so later seeds in the same run skip it; reset to -1 below.
            for(var pq = 0; pq < tail; pq++){ body[queue[pq]] = -2; wl[queue[pq]] = -1; }
            continue;
          }
          autoBody.areaM2 = autoBody.cells * cellAreaM2;
          bodies.push(autoBody);
        }
        for(i = 0; i < n; i++){ if(body[i] === -2) body[i] = -1; }
      }

      //--- 5. river hydraulics + stamping ------------------------------------------
      if(onProgress) onProgress(0.6, 'rivers');
      var velX = new Float32Array(n), velZ = new Float32Array(n);
      var energy = new Float32Array(n);
      var type = new Uint8Array(n);
      var stampQ = new Float32Array(n);      //strongest channel that wetted each cell wins vel/energy
      var stampD2 = new Float32Array(n).fill(Infinity);   //...and among equals, the NEAREST centre
      var stampC = new Int32Array(n).fill(-1);             //the centre whose stamp owns the velocity
      var isFall = new Uint8Array(n);
      var fallW = new Float32Array(n), fallQ = new Float32Array(n);
      var riverCells = 0, maxQ = 0;
      //Per stamped cell, the NEAREST centreline cell (ties → the lower surface): its surface,
      //its depth, and its index. The level is written after every disc has been stamped.
      var nearD2 = new Float32Array(n).fill(Infinity);
      var nearS = new Float32Array(n), nearDep = new Float32Array(n);
      var nearC = new Int32Array(n).fill(-1);
      var surfC = new Float32Array(n), isCentre = new Uint8Array(n);   //per centreline cell

      var slopeFallTan = Math.tan(P.waterfallSlopeDeg * DEG2RAD);
      var sqrtHalf = Math.SQRT1_2;
      //Fall steps up front, so a reach's Manning slope can stop at the lip: measured across
      //it, 8 cells of creek above an 18 m fall read a slope of 2 and ran 9 cm deep at 34 m/s.
      var fallStep = new Uint8Array(n);
      for(i = 0; i < n; i++){
        var dF = down[i];
        //A lake cell counts only as its OUTLET: a pool that spills straight over a step (a
        //cascade's tread pool, a lake at a cliff) has its fall start inside the body.
        if(dF < 0 || Q[i] < P.minRiverDischarge || (body[i] >= 0 && body[dF] >= 0)) continue;
        var fxF = (dF % w) - (i % w), fyF = ((dF - dF % w) / w) - ((i - i % w) / w);
        var dropF = Math.max(0, (g[i] - g[dF]) * vScale);
        if(_isFallStep(g, down, i, dF, w, h, spacing, vScale, dropF, spacing * ((fxF !== 0 && fyF !== 0) ? 1.41421356 : 1), slopeFallTan)) fallStep[i] = 1;
      }
      var brinkCap = P.brinkDrawdown ? _brinkDrawdown(g, down, Q, body, fallStep, n, w, spacing, vScale, P) : null;
      //Each cell's main stem upstream: the donor carrying the most water (the flow heading below).
      var mainUp = new Int32Array(n).fill(-1), mainUpQ = new Float32Array(n);
      for(i = 0; i < n; i++){
        var dU = down[i];
        if(dU >= 0 && body[i] < 0 && Q[i] > mainUpQ[dU]){ mainUpQ[dU] = Q[i]; mainUp[dU] = i; }
      }

      for(k = 0; k < n; k++){
        i = order[k];
        var q = Q[i];
        if(q > maxQ) maxQ = q;
        if(q < P.minRiverDischarge) continue;
        if(body[i] >= 0){                    //through-lake flow is already underwater — skip stamping
          //...but a lake that spills over a fall starts the fall at its outlet cell.
          if(fallStep[i] && down[i] >= 0 && body[down[i]] < 0){
            isFall[i] = 1; fallQ[i] = q;
            fallW[i] = _riverWidthM(q, P, spacing);
          }
          continue;
        }
        var di = down[i];
        if(di < 0) continue;
        riverCells++;

        //Bed slope along the flow direction, on GROUND (F only routes; the bed is real).
        var cx2 = i % w, cy2 = (i - cx2) / w;
        var dxc = (di % w) - cx2, dyc = ((di - (di % w)) / w) - cy2;
        var stepM = spacing * ((dxc !== 0 && dyc !== 0) ? 1.41421356 : 1);
        var dropM = Math.max(0, (g[i] - g[di]) * vScale);
        //Manning on the reach slope; the one-step drop still classifies falls below.
        var S = _reachSlope(g, down, i, w, spacing, vScale, P.reachSlopeCells, P.minChannelSlope, fallStep);

        //Hydraulic geometry + Manning: w ∝ √Q; Q = (1/n)·w·d^(5/3)·√S → d, then v = Q/(w·d).
        var widthM = _riverWidthM(q, P, spacing);
        var depthM = Math.pow(q * P.manningN / (widthM * Math.sqrt(S)), 0.6);
        if(depthM < 0.02) depthM = 0.02;
        var vMs = q / (widthM * depthM);
        var hydD = depthM;
        //...on the GROUND's own cross-section, where it has one (_sectionFlow): the level rises
        //until Manning over the real wetted section carries q. The w × d rectangle ignored the
        //terrain, so a channel narrower than widthK·√Q had to run its discharge at 7-10 m/s once
        //the export was made to carry it (falls-lab, 2026-09-22). Outside widthK·√Q the section
        //is walled, so open ground still gets the rectangle.
        if(P.sectionHydraulics){
          var sec = _sectionFlow(g, down, i, di, w, h, spacing, vScale, q, S, P.manningN, 0.5 * widthM, P.sectionMaxDepthM, fallStep);
          if(sec){
            depthM = Math.max(0.02, sec.level - g[i] * vScale);
            vMs = q / sec.area;
            hydD = sec.area / sec.top;
          }
        }
        //...and never deeper than a fall downstream lets it stand (_brinkDrawdown): Manning on a
        //flat approach piled 2.3 m of water 7 m behind falls-lab C's lip, a surface RISING
        //downstream (Dante's "upwelling", 2026-09-23).
        //The lip cell itself IS the brink: Manning on its own step (a face metres high over one
        //cell) left it a 2 cm film, the creek thinning to nothing just as it goes over.
        if(brinkCap && brinkCap.lip[i] && isFinite(brinkCap[i])) depthM = Math.max(depthM, brinkCap[i]);
        if(brinkCap && depthM > brinkCap[i]){
          var topW = (sec && P.sectionHydraulics) ? Math.max(sec.top, 0.5 * spacing) : widthM;
          depthM = Math.max(0.02, brinkCap[i]); vMs = q / (topW * depthM); hydD = depthM;
        }
        if(depthM < P.minRiverDepthM) depthM = P.minRiverDepthM;
        var Fr = vMs / Math.sqrt(GRAVITY * hydD);
        var e = Fr / P.froudeWhitewater; if(e > 1) e = 1;

        //Waterfall: the bed drops steeper than the threshold along the flow (_isFallStep).
        var fall = _isFallStep(g, down, i, di, w, h, spacing, vScale, dropM, stepM, slopeFallTan);
        if(fall){ isFall[i] = 1; fallW[i] = widthM; fallQ[i] = q; e = 1; }

        //Flow direction, world axes (grid x → world X, grid y → world Z), normalized: the reach's
        //own heading, the chord from flowTangentCells up the main stem to as many down it. One D8
        //step is one of 8 directions, and a creek running between them zigzagged, its current
        //swinging ±45° cell to cell and across the channel at every bend (11% of sunken-shores'
        //creek cells more than 45° off the creek's course; the chord, 1.7%). Dante, 2026-10-26:
        //"water in our rivers seems to emanate from sides instead of following the flow".
        var ta = i, tb = di;
        for(var tk = 0; tk < P.flowTangentCells; tk++){
          if(mainUp[ta] >= 0) ta = mainUp[ta];
          if(down[tb] >= 0 && body[tb] < 0) tb = down[tb];
        }
        var tdx = (tb % w) - (ta % w), tdy = ((tb - tb % w) / w) - ((ta - ta % w) / w);
        if(!(tdx * dxc + tdy * dyc > 0)){ tdx = dxc; tdy = dyc; }   //a hairpin: keep the step
        var invLen = 1 / Math.sqrt(tdx * tdx + tdy * tdy);
        var dirX = tdx * invLen, dirZ = tdy * invLen;

        //Stamp the wet stadium. The water surface is horizontal ACROSS the channel and
        //follows the bed ALONG it: every cell takes the level of its NEAREST centreline
        //cell, which on a D8 path is the one straight across the flow. (Taking the max over
        //overlapping discs made a disc from one cell uphill jut `slope·cellsize` above the
        //water on a steep reach: the steeper-reads-DEEPER inversion check-rivers guards.
        //The older min(bed here, bed at centre) + depth cured that by DRAPING the low bank:
        //water `depth` thick on ground that falls away, a surface sloping across the flow,
        //and a-water turned the current sideways down it. That was a third of island-sholes'
        //creek cells on 2026-09-18.) The level is written after the loop (below).
        //Velocity fades parabolically toward the banks; the strongest stamping channel wins
        //contested cells so confluences keep the trunk's direction.
        var depthN = depthM / vScale;
        var surfN = g[i] + depthN;
        surfC[i] = surfN; isCentre[i] = 1;
        var rCells = Math.max(0, Math.ceil((widthM * 0.5) / spacing));
        var r2 = Math.pow(widthM * 0.5 / spacing + 0.5, 2);
        var seedType = e >= P.whitewaterTypeAt ? P.typeWhitewater : P.typeRiver;
        for(var sy = cy2 - rCells; sy <= cy2 + rCells; sy++){
          if(sy < 0 || sy >= h) continue;
          for(var sx = cx2 - rCells; sx <= cx2 + rCells; sx++){
            if(sx < 0 || sx >= w) continue;
            var ddx = sx - cx2, ddy = sy - cy2;
            var dr2 = ddx * ddx + ddy * ddy;
            if(dr2 > r2) continue;
            var j = sy * w + sx;
            if(body[j] >= 0) continue;                  //never restamp lakes/ocean
            if(dr2 < nearD2[j] || (dr2 === nearD2[j] && surfN < nearS[j])){
              nearD2[j] = dr2; nearS[j] = surfN; nearDep[j] = depthN; nearC[j] = i;
            }
            //Velocity on EVERY disc cell: which ones end up wet is decided in 5b (the tilted
            //level can stand above surfN on a section's upstream side), and stage 6 clears the
            //dry ones. A wet cell with no velocity would read as still water outside any body.
            //Equal discharge (every cell of one reach, to within 1 %: it drifts ~2e-4 along one)
            //goes to the nearest centre: the first disc to reach a cell is centred up to a radius
            //upstream, and its bank fade shipped 35-45% of the channel's speed on the centreline
            //(depth × speed carried 1/7 of Q). A confluence changes Q by far more than 1 %.
            if(q > stampQ[j] * 1.01 || (q >= stampQ[j] * 0.99 && dr2 < stampD2[j])){
              stampQ[j] = q; stampD2[j] = dr2; stampC[j] = i;
              var fade = 1 - dr2 / (r2 + 1);
              var vCell = vMs * (0.35 + 0.65 * fade);
              velX[j] = dirX * vCell; velZ[j] = dirZ * vCell;
              energy[j] = e;
              type[j] = seedType;
            }
          }
        }
      }
      //One run of fall cells down the flow from its head `i` (met first in `order`, upstream
      //first), as stage 7 draws it, marking its cells in `seen`. `keep`: tall, strong and (on
      //carved ground) steep enough for a sheet; the rest is a steep creek.
      var fallRun = function(i, seen){
        var top = i, bot = i, widthSum = fallW[i], qMax = fallQ[i], count = 1, cells = [i];
        seen[i] = 1;
        var cur = down[i];
        while(cur >= 0 && !seen[cur]){
          //Bridge ONE non-fall cell between fall cells: D8 skirting a step's edge dropped 1.8 m,
          //then 0.2 m, then 1.2 m, and both pieces fell under waterfallMinDropM (falls-lab B).
          //Only a piece that would otherwise be culled bridges: a finished step does not, or a
          //staircase's one-cell treads merged its steps into one fall.
          if(!isFall[cur]){
            var nx2 = down[cur];
            if(nx2 < 0 || !isFall[nx2] || seen[nx2]) break;
            if((g[top] - g[cur]) * vScale >= P.waterfallMinDropM) break;
            seen[cur] = 1; cells.push(cur); cur = nx2;
          }
          seen[cur] = 1; cells.push(cur); bot = cur;
          widthSum += fallW[cur]; if(fallQ[cur] > qMax) qMax = fallQ[cur];
          count++; cur = down[cur];
        }
        var botEnd = down[bot] >= 0 ? down[bot] : bot;   //foot = first non-fall cell below
        var dropM = (g[top] - g[botEnd]) * vScale;
        //A trickle down a rock face is a steep creek, not a waterfall: every 5 cm³/s rivulet
        //that crossed a canyon wall sprouted a sheet of its own (Dante 2026-10-24).
        var keep = dropM >= P.waterfallMinDropM && qMax >= P.waterfallMinDischargeM3s;
        //HYSTERESIS on carved ground (opts.fallSites: the editor's re-solve and Compile's). The carve
        //made a site for every fall the uncarved ground had; it also trims slopes a little, and a
        //reach just under waterfallSlopeDeg came back just over it, a fall with no site, drawn over
        //the raw slope (sunken-shores, 2026-10-25). Away from every site a new fall must be
        //clearly steeper: waterfallUnsitedSlopeDeg, over its whole drop. A real cliff still is.
        if(keep && opts.fallSites && opts.fallSites.length && P.waterfallUnsitedSlopeDeg > P.waterfallSlopeDeg &&
           _siteFor(top % w, (top - top % w) / w, opts.fallSites, spacing) < 0){
          var runM = 0;
          for(var c8 = 1; c8 < cells.length; c8++) runM += _stepLen(cells[c8 - 1], cells[c8], w, spacing);
          runM += _stepLen(bot, botEnd, w, spacing);
          if(dropM < Math.tan(P.waterfallUnsitedSlopeDeg * DEG2RAD) * runM) keep = false;
        }
        return { top: top, bot: bot, botEnd: botEnd, cur: cur, cells: cells, widthSum: widthSum, count: count, qMax: qMax, dropM: dropM, keep: keep };
      };
      //A run stage 7 will not draw is rapids: no sheet hides its surface, so the surface below
      //goes on sloping down it like any reach's. Held flat per step (a fall's), each step stamped
      //a terrace of its own and the ground showed at every riser between (sunken-shores 670,384,
      //a 1.8 m chute to the sea: "layered stripes of land in front of the water", 2026-10-25).
      //A run that ends on another fall's face stays a fall: that sheet covers it.
      var runSeen = new Uint8Array(n);
      for(k = 0; k < n; k++){
        i = order[k];
        if(!isFall[i] || runSeen[i]) continue;
        var run5 = fallRun(i, runSeen);
        if(run5.keep || (run5.cur >= 0 && isFall[run5.cur])) continue;
        for(var rc5 = 0; rc5 < run5.cells.length; rc5++) fallStep[run5.cells[rc5]] = 0;
      }
      //THE GROUND AS IT IS from here on. A breached dam (_breachDams) is cut in the solve's own copy of
      //the ground, to route by; the terrain never gets that cut. Laid in it, a creek ran 31 cm deep in
      //a one-cell notch that does not exist, 6 cm over the real rim (checkerboard-islands' spring,
      //2026-12-17; sunken-shores breaches 560 of them). Its surface stands its own depth over the
      //real rim, and the hollow behind fills to it (the backwater below, 5d's pockets).
      if(gIn !== g){
        for(i = 0; i < n; i++) if(isCentre[i] && gIn[i] > g[i]) surfC[i] += gIn[i] - g[i];
        g = gIn;
      }
      //A surface no higher than the water it runs into lets it stand: where that water is lower,
      //the flow over this bed accelerates to it and stands at critical depth, not Manning's normal
      //depth, and the surface may fall at most a creek's steepest slope (waterfallSlopeDeg) per
      //step. Downstream first, so a lowered centre bounds the one above it. Manning on a bed that
      //rises downstream (a slope at its floor) stood 2.85 m of water a step above a surface 2.4 m
      //lower, and the stamp carried that up the bank (sunken-shores 515,333, 2026-10-25).
      //Fall lips keep their brink drawdown.
      for(k = n - 1; k >= 0; k--){
        i = order[k];
        if(!isCentre[i] || fallStep[i]) continue;
        var dB = down[i];
        if(dB < 0) continue;
        var sB = isCentre[dB] ? surfC[dB] : (body[dB] >= 0 ? wl[dB] : -Infinity);
        if(!(sB > -Infinity)) continue;
        var wB = _riverWidthM(Q[i], P, spacing);
        var ycN = Math.max(Math.cbrt(Math.pow(Q[i] / wB, 2) / GRAVITY), P.minRiverDepthM) / vScale;
        var bxB = (dB % w) - (i % w), byB = ((dB - dB % w) / w) - ((i - i % w) / w);
        var capB = Math.max(sB, g[i] + ycN) + slopeFallTan * spacing * ((bxB !== 0 && byB !== 0) ? 1.41421356 : 1) / vScale;
        //Drowned by the water below (that stands over this bed by more than the critical depth), it is
        //a backwater: its surface rises upstream by friction alone, not by a creek's steepest slope.
        //At a spring's hollow that slope climbed half a metre over the rim in six cells, and the edge
        //ramp (5e) then drained the whole spring to a film (checkerboard-islands, 2026-12-17).
        //(Only over a bed that is flat or rises: on one that falls, Manning's normal depth above holds.)
        if(P.backwaterMaxM > 0 && (sB - g[i]) * vScale > Math.cbrt(Math.pow(Q[i] / wB, 2) / GRAVITY) &&
           _reachSlope(g, down, i, w, spacing, vScale, P.reachSlopeCells, 0, fallStep) < 1.5 * P.carveMinSlope){
          var hB = (sB - g[i]) * vScale, nq = P.manningN * Q[i] / wB;
          capB = sB + nq * nq / Math.pow(hB, 10 / 3) * spacing * ((bxB !== 0 && byB !== 0) ? 1.41421356 : 1) / vScale;
        }
        if(surfC[i] > capB) surfC[i] = Math.max(capB, g[i] + 0.02 / vScale);
      }
      //WATER BACKS UP. Where a centre's surface stands under the one below it, the bed between is flat
      //or rises (a spring's hollow, a pool's tail), and the water above fills to the level below, up
      //to backwaterMaxM over its own depth. Only then is the rest cut down by the rule that follows:
      //it lowers the DOWNSTREAM side, so one shallow centre at a spring left the whole creek below
      //it 4-14 cm deep, inside a-water's thin-water fade (checkerboard-islands, 2026-12-17).
      //Downstream first, so a raise carries up the reach. Over both arms of a fork: a split cell
      //backs up to whichever arm stands higher.
      if(P.backwaterMaxM > 0){
        var backN = P.backwaterMaxM / vScale;
        for(k = n - 1; k >= 0; k--){
          i = order[k];
          if(!isCentre[i] || fallStep[i]) continue;
          var toB = -Infinity;
          if(down[i] >= 0 && isCentre[down[i]]) toB = surfC[down[i]];
          if(down2[i] >= 0 && isCentre[down2[i]] && surfC[down2[i]] > toB) toB = surfC[down2[i]];
          if(toB > surfC[i]) surfC[i] = Math.min(toB, surfC[i] + backN);
        }
      }
      //A LAKE POURS OVER ITS RIM AS A TONGUE. A lake held over its rim (its level is the author's)
      //ended at the last lake cell, and its creek began beside it on the bare rim: a wall of water
      //1.1 m high, then 4 cm of creek (checkerboard-islands' crater, 7.0 m over a 6.0 m rim,
      //2026-12-17). The surface now leaves at the lake's level
      //and comes down to the creek's own at lakeTongueSlope. Every outlet has its own.
      if(P.lakeTongueSlope > 0){
        for(var lp5 = 0; lp5 < lakePours.length; lp5++){
          var tc5 = lakePours[lp5].cell, tDist = 0;
          if(!isCentre[tc5] || body[tc5] >= 0) continue;
          var headT = Math.min(Math.max(0, lakePours[lp5].level - g[tc5]), P.lakeTongueMaxM / vScale);
          var tTop = g[tc5] + headT;      //(from the lake's own level: a step here is a wall a-water does not draw)
          while(tc5 >= 0 && isCentre[tc5] && !fallStep[tc5]){
            var tL = tTop - P.lakeTongueSlope * tDist / vScale;
            if(!(tL > surfC[tc5])) break;
            surfC[tc5] = tL;
            var tn5 = down[tc5];
            if(tn5 >= 0) tDist += _stepLen(tc5, tn5, w, spacing);
            tc5 = tn5;
          }
        }
      }
      //...and the approach to a lip never RISES toward it. The brink floors its lip at critical
      //depth, which is right over a mild approach (the M2 curve comes DOWN to yc), but on a steep
      //one the creek above runs supercritical, shallower than yc, so the lip stood a step of water
      //above the creek behind it and every fall's brink jutted up into a little ramp (Dante,
      //2026-11-25: "waterfalls near their lips tend to jut upwards"). Upstream first, along the
      //main stem, over the drawdown reach and the lip: each centre stands no higher than the one
      //feeding it plus brinkMaxRiseM, and never below a film over its own bed.
      if(brinkCap){
        var riseN = Math.max(0, P.brinkMaxRiseM || 0) / vScale;
        for(k = 0; k < n; k++){
          i = order[k];
          if(!isCentre[i] || !(brinkCap.lip[i] || isFinite(brinkCap[i]))) continue;
          var uA = mainUp[i];
          if(uA < 0 || !isCentre[uA] || (fallStep[uA] && !brinkCap.lip[uA])) continue;
          var capA = surfC[uA] + riseN;
          if(surfC[i] > capA) surfC[i] = Math.max(capA, g[i] + 0.02 / vScale);
        }
      }

      //--- 5b. the channel surface: flat across the flow, continuous along it ----------
      //The surface over every disc is the HARMONIC extension of the centreline: centreline
      //cells are pinned at their hydraulic surface (bed + Manning depth), every other disc
      //cell relaxes to the mean of its neighbours. Across a straight channel that is flat;
      //along it, it slopes with the centreline; round a D8 bend, at a confluence and between
      //two reaches that pass close, it blends instead of stepping. (Each cell simply taking its
      //nearest centre's level stepped wherever the nearest centre changed: 73% of the creek
      //edges standing >15 cm over dry ground on island-sholes were such seams.) The start is
      //that nearest-centre level tilted along the centre's flow step, so few sweeps are needed.
      //A cell lower than its centre's bed is deeper than the channel by the difference; past
      //stampBelowBedM the bank is falling away down a slope and the surface follows the ground.
      var belowBedN = P.stampBelowBedM / vScale;
      var dom = [], lvD = new Float32Array(n);
      for(i = 0; i < n; i++){
        var kC = nearC[i];
        if(kC < 0) continue;
        dom.push(i);
        var lvS = surfC[kC];
        var dK = down[kC];
        //Only along a reach: a centre stepping into a lake or over a fall drops by far more than
        //its creek's slope, and one step of that is metres up the bank beside it.
        if(!isCentre[i] && dK >= 0 && body[dK] < 0 && !fallStep[kC]){
          var kx = kC % w, ky = (kC - kx) / w;
          var dxk = (dK % w) - kx, dyk = ((dK - dK % w) / w) - ky;
          var stepK = (dxk !== 0 && dyk !== 0) ? 1.41421356 : 1;
          var sDown = isCentre[dK] ? surfC[dK] : lvS;
          var perCell = (lvS - sDown) / stepK;
          if(perCell > 0){
            //At most one step either way: the nearest centre sits about straight across, so a
            //cell further along its step belongs to a bend, and its own reach is not this one.
            //Unclamped, a centre stepping 0.9 m into a pond tilted a bank cell 9 steps back up
            //its diagonal 5.9 m, and the water draped up the hill at the 5b cap, ground + 1.4 m
            //(sunken-shores 655,390, 2026-10-25: "the water just sort of forms out of the rock").
            var ix = i % w, iy = (i - ix) / w;
            var alongK = ((ix - kx) * dxk + (iy - ky) * dyk) / stepK;
            if(alongK < -stepK) alongK = -stepK; else if(alongK > stepK) alongK = stepK;
            lvS -= perCell * alongK;
          }
        }
        lvD[i] = isCentre[i] ? surfC[i] : lvS;
      }
      var lvT = new Float32Array(n);
      for(var sweep = 0; sweep < P.stampSmoothSweeps; sweep++){
        for(var di2 = 0; di2 < dom.length; di2++){
          var cD = dom[di2];
          if(isCentre[cD]){ lvT[cD] = lvD[cD]; continue; }
          var cx3 = cD % w, cy3 = (cD - cx3) / w, sumL = 0, sumW = 0;
          for(k = 0; k < 8; k++){
            var nx3 = cx3 + _NB[k][0], ny3 = cy3 + _NB[k][1];
            if(nx3 < 0 || nx3 >= w || ny3 < 0 || ny3 >= h) continue;
            var nj3 = ny3 * w + nx3;
            if(nearC[nj3] < 0) continue;
            //Never average across a fall: a lip's neighbours stamped by the fall face stand
            //metres lower, and their level leaked ~6 cells up the creek, drying its sides.
            if(fallStep[nearC[nj3]] !== fallStep[nearC[cD]]) continue;
            var wt3 = 1 / _NB[k][2];
            sumL += lvD[nj3] * wt3; sumW += wt3;
          }
          lvT[cD] = sumW > 0 ? sumL / sumW : lvD[cD];
        }
        for(di2 = 0; di2 < dom.length; di2++) lvD[dom[di2]] = lvT[dom[di2]];
      }
      //A cell further below its centre's bed than a fall's slope reaches is over a drop, not on
      //a bank: the disc of a lip or face cell reached across the rock beside the sheet, and the
      //cap below draped water ground + 0.8 m down the pool's wall (sunken-shores 502,646,
      //2026-10-26: "water that just lives on the wall like it's a kind of river").
      //Nor does a centre down the face itself (a fall step below another) have banks: across from
      //it is the cliff beside the sheet, and its disc stood water there at the sheet's mid-height.
      //The lip's disc keeps the brink's width.
      var onFace = new Uint8Array(n);
      for(i = 0; i < n; i++) if(fallStep[i] && down[i] >= 0 && fallStep[down[i]]) onFace[down[i]] = 1;
      for(di2 = 0; di2 < dom.length; di2++){
        i = dom[di2];
        var kF = nearC[i];
        if(!isCentre[i] && onFace[kF]) continue;
        if(!isCentre[i] && (g[kF] - g[i]) * vScale > P.stampBelowBedM &&
           (g[kF] - g[i]) * vScale > Math.sqrt(nearD2[i]) * spacing * slopeFallTan) continue;
        var lvF = lvD[i];
        var capS = g[i] + nearDep[i] + belowBedN;
        if(lvF > capS) lvF = capS;
        if(lvF > g[i] && lvF > wl[i]) wl[i] = lvF;
      }

      //--- 5c. a pond a creek flows through stands at its outlet's surface ---------------
      //An auto-pond is claimed at its spill (F0: the lowest rim), but the creek leaving it
      //runs `depth` deep OVER that rim, so the pond sat below the creek flowing out of it and
      //below the creek stamped round it (0.34 m at island-sholes' wtr-10 spring, 2026-09-18).
      //Real water stands at the outlet's surface: the head over the rim that drives the
      //outflow. The body keeps its cells; the rim cells it now overtops fill in 5d, and only
      //when they close. User lakes keep their authored level.
      var raisedPonds = 0;
      if(bodies.length){
        var outletL = new Float32Array(bodies.length).fill(-1);
        for(i = 0; i < n; i++){
          var bO = body[i];
          if(bO < 0 || !bodies[bO].auto) continue;
          var dO = down[i];
          if(dO < 0 || body[dO] >= 0 || nearC[dO] < 0 || wl[dO] < 0) continue;
          if(wl[dO] > outletL[bO]) outletL[bO] = wl[dO];
        }
        var raiseMaxN = P.pondRaiseMaxM / vScale;
        for(k = 0; k < bodies.length; k++){
          var bR = bodies[k];
          if(!(outletL[k] > bR.level)) continue;
          bR.rimLevel = bR.level;
          bR.level = Math.min(outletL[k], bR.level + raiseMaxN);
          raisedPonds++;
        }
        if(raisedPonds){
          for(i = 0; i < n; i++){
            if(body[i] >= 0 && bodies[body[i]].rimLevel !== undefined) wl[i] = bodies[body[i]].level;
          }
        }
      }

      //--- 5d. hollows beside the water fill when they close -----------------------------
      //A dry cell lower than the water next to it is a floating edge. When the dry ground
      //around it dips and rises again (83% of island-sholes' floating creek edges close
      //within 40 cells, half within 3), the hollow is part of the water: flood the connected
      //dry cells under that level, up to pocketMaxCells, each at the level of its nearest
      //wet cell. Then UNFILL any filled cell that would stand above a dry neighbour's
      //ground, until none does, so the fill can only ever remove floating edges and never
      //walk one outward (the 2026-09-15 fringe stamp's failure). What survives is the
      //fall-away: water above a bank that keeps dropping, which no fill can hold.
      var pocketCells = 0;
      var pocketOf = new Int32Array(n).fill(-2);   //-2 not filled · -1 creek hollow · ≥0 that pond's
      var epsN = 0.02 / vScale;
      var slopeTauN = slopeFallTan * spacing / vScale;
      var regId = new Int32Array(n), regCount = 0;
      var visitedP = new Uint8Array(n);
      var pLvl = new Float32Array(n), pSrc = new Int32Array(n), pCom = new Uint8Array(n);
      var pocketMax = Math.max(P.pocketMaxCells, Math.round(P.pocketMaxM2 / cellAreaM2));
      var reg = new Int32Array(pocketMax + 1);
      var work = new Int32Array(n);
      //Water a hollow may take its level from: a creek, or an auto-pond raised in 5c. Never a
      //user lake (a painted lake's water exists only inside its paint) or the ocean; those
      //cells are walls here.
      var fillsFrom = function(c){
        return wl[c] >= 0 && (body[c] < 0 || bodies[body[c]].rimLevel !== undefined);
      };
      for(var s0 = 0; s0 < n; s0++){
        if(wl[s0] >= 0 || visitedP[s0] || body[s0] >= 0 || (dryMask && dryMask[s0])) continue;
        var sx0 = s0 % w, sy0 = (s0 - sx0) / w;
        var lam = -Infinity;
        for(k = 0; k < 8; k++){
          var ax = sx0 + _NB[k][0], ay = sy0 + _NB[k][1];
          if(ax < 0 || ax >= w || ay < 0 || ay >= h) continue;
          var aj = ay * w + ax;
          if(!fillsFrom(aj)) continue;
          if(wl[aj] > lam) lam = wl[aj];
        }
        if(!(lam > g[s0] + epsN)) continue;
        //Gather the connected dry cells under lam (abort on the cap or the map border).
        var rid = ++regCount, rn = 0, ok = true, rh = 0;
        reg[rn++] = s0; regId[s0] = rid; visitedP[s0] = 1;
        while(rh < rn){
          var rc = reg[rh++];
          var rcx = rc % w, rcy = (rc - rcx) / w;
          if(rcx === 0 || rcy === 0 || rcx === w - 1 || rcy === h - 1){ ok = false; break; }
          for(k = 0; k < 8; k++){
            var rj = (rcy + _NB[k][1]) * w + rcx + _NB[k][0];
            if(regId[rj] === rid || wl[rj] >= 0 || body[rj] >= 0) continue;
            if(g[rj] >= lam || (dryMask && dryMask[rj])) continue;
            if(rn >= pocketMax){ ok = false; break; }
            reg[rn++] = rj; regId[rj] = rid; visitedP[rj] = 1;
          }
          if(!ok) break;
        }
        if(!ok) continue;
        //Level = the nearest wet cell's (BFS from the region's wet rim; ties → higher).
        var qh = 0, qt = 0;
        for(var ri = 0; ri < rn; ri++){
          var c0 = reg[ri], c0x = c0 % w, c0y = (c0 - c0x) / w, best = -Infinity, bestSrc = -1;
          pSrc[c0] = -1; pCom[c0] = 0;
          for(k = 0; k < 8; k++){
            var bj = (c0y + _NB[k][1]) * w + c0x + _NB[k][0];
            if(regId[bj] === rid || !fillsFrom(bj)) continue;
            if(wl[bj] > best){ best = wl[bj]; bestSrc = bj; }
          }
          if(bestSrc >= 0){ pLvl[c0] = best; pSrc[c0] = bestSrc; work[qt++] = c0; }
        }
        while(qh < qt){
          var qc = work[qh++], qcx = qc % w, qcy = (qc - qcx) / w;
          for(k = 0; k < 8; k++){
            var qj = (qcy + _NB[k][1]) * w + qcx + _NB[k][0];
            if(regId[qj] !== rid || pSrc[qj] >= 0) continue;
            pLvl[qj] = pLvl[qc]; pSrc[qj] = pSrc[qc]; work[qt++] = qj;
          }
        }
        //...and no higher than the water round it lets it stand: a hollow open to a creek drains
        //into it wherever it touches it, so no cell stands above its neighbours' water by more
        //than a creek's steepest surface (waterfallSlopeDeg). Nearest-wet alone stood a hollow
        //beside a steep reach at the level from upstream, 2.5 m over the creek a cell away
        //(sunken-shores 512,335, 2026-10-25).
        for(var sweepP = 0; sweepP < rn; sweepP++){
          var lowered = false;
          for(ri = 0; ri < rn; ri++){
            var lc = reg[ri];
            if(pSrc[lc] < 0) continue;
            var lcx = lc % w, lcy = (lc - lcx) / w, cap = pLvl[lc];
            for(k = 0; k < 8; k++){
              var lj = (lcy + _NB[k][1]) * w + lcx + _NB[k][0];
              var nl = regId[lj] === rid ? (pSrc[lj] >= 0 ? pLvl[lj] : Infinity) : (wl[lj] >= 0 ? wl[lj] : Infinity);
              if(nl + slopeTauN * _NB[k][2] < cap) cap = nl + slopeTauN * _NB[k][2];
            }
            if(cap < pLvl[lc] - 1e-9){ pLvl[lc] = cap; lowered = true; }
          }
          if(!lowered) break;
        }
        //Commit what stands above its own ground, then unfill anything that would float.
        qh = 0; qt = 0;
        for(ri = 0; ri < rn; ri++){
          var cc = reg[ri];
          if(pSrc[cc] >= 0 && pLvl[cc] > g[cc] + epsN){ pCom[cc] = 1; work[qt++] = cc; }
        }
        while(qh < qt){
          var uc = work[qh++];
          if(!pCom[uc]) continue;
          var ucx = uc % w, ucy = (uc - ucx) / w, floats = false;
          for(k = 0; k < 8; k++){
            var ux = ucx + _NB[k][0], uy = ucy + _NB[k][1];
            if(ux < 0 || ux >= w || uy < 0 || uy >= h) continue;
            var uj = uy * w + ux;
            var dryJ = regId[uj] === rid ? !pCom[uj] : wl[uj] < 0;
            if(dryJ && g[uj] < pLvl[uc] - epsN){ floats = true; break; }
          }
          if(!floats) continue;
          pCom[uc] = 0;
          for(k = 0; k < 8; k++){
            var vj = (ucy + _NB[k][1]) * w + ucx + _NB[k][0];
            if(regId[vj] === rid && pCom[vj] && qt < n) work[qt++] = vj;
          }
        }
        for(ri = 0; ri < rn; ri++){
          var fc = reg[ri];
          if(!pCom[fc]) continue;
          var sc = pSrc[fc];
          wl[fc] = pLvl[fc];
          //A backwater of whatever filled it: a creek's hollow drifts slowly with the creek,
          //a pond's is still (exact zeros, like the pond).
          velX[fc] = velX[sc] * 0.35; velZ[fc] = velZ[sc] * 0.35;
          energy[fc] = energy[sc] * 0.35;
          type[fc] = body[sc] >= 0 ? P.typeLake : type[sc];
          pocketOf[fc] = body[sc] >= 0 ? body[sc] : -1;
          pocketCells++;
        }
      }

      //--- 5e. edges nothing contains come down to the ground ----------------------------
      //What 5d could not close is water standing above lower dry ground: a bank that falls
      //away, a spill the D8 routing cannot split off. Nothing holds the surface up there, so
      //it must come down to that ground at the edge instead of ending in the air (without
      //this, 10.7% of island-sholes' dry creek-side cells had water >15 cm deep standing
      //over them, p99 0.65 m; with it 0.8%, p99 0.14 m).
      //  Raised ponds: stand no higher than their lowest uncontained rim (never below the
      //  spill they were claimed at); pond-filled hollows follow them down.
      //  Flowing water: the surface is bounded by the lowest uncontained edge ground plus
      //  edgeSurfaceSlope per metre inward (a multi-source Dijkstra through the flowing
      //  cells), never shallower than edgeMinDepthM on its own ground.
      if(raisedPonds){
        var rimMin = new Float32Array(bodies.length).fill(Infinity);
        for(i = 0; i < n; i++){
          var bP = body[i];
          if(bP < 0 || bodies[bP].rimLevel === undefined) continue;
          var px0 = i % w, py0 = (i - px0) / w;
          for(k = 0; k < 8; k++){
            var pxx = px0 + _NB[k][0], pyy = py0 + _NB[k][1];
            if(pxx < 0 || pxx >= w || pyy < 0 || pyy >= h) continue;
            var pj = pyy * w + pxx;
            if(wl[pj] < 0 && g[pj] < rimMin[bP]) rimMin[bP] = g[pj];
          }
        }
        var lowered = false;
        for(k = 0; k < bodies.length; k++){
          var bL = bodies[k];
          if(bL.rimLevel === undefined || !(rimMin[k] < bL.level)) continue;
          bL.level = Math.max(bL.rimLevel, rimMin[k]);
          lowered = true;
        }
        if(lowered){
          for(i = 0; i < n; i++){
            var bI = body[i] >= 0 ? body[i] : pocketOf[i];
            if(bI < 0 || bodies[bI].rimLevel === undefined || wl[i] <= bodies[bI].level) continue;
            wl[i] = bodies[bI].level;
            if(body[i] < 0 && wl[i] <= g[i]) wl[i] = -1;
          }
        }
      }
      var slopeCellN = P.edgeSurfaceSlope * spacing / vScale;
      var filmN = P.edgeMinDepthM / vScale;
      //Flowing = stamped or creek-filled, not a body.
      var flex = function(c){ return wl[c] >= 0 && body[c] < 0 && (nearC[c] >= 0 || pocketOf[c] === -1); };
      var flexCount = 0;
      for(i = 0; i < n; i++){ if(flex(i)) flexCount++; }
      var U = new Float32Array(n).fill(Infinity);
      var hCap = 9 * flexCount + 1;      //a cell is pushed once per improving neighbour at most
      var hI = new Uint32Array(hCap), hK = new Float32Array(hCap), hN = 0;
      function upush(c, key){
        if(hN >= hCap) return;             //unreachable by the bound above; never overrun
        var p0 = hN++; hI[p0] = c; hK[p0] = key;
        while(p0 > 0){
          var pp = (p0 - 1) >> 1;
          if(hK[pp] <= hK[p0]) break;
          var ti = hI[pp], tk = hK[pp]; hI[pp] = hI[p0]; hK[pp] = hK[p0]; hI[p0] = ti; hK[p0] = tk; p0 = pp;
        }
      }
      function upop(){
        var top = hI[0]; hN--;
        if(hN > 0){
          hI[0] = hI[hN]; hK[0] = hK[hN];
          var c1 = 0;
          for(;;){
            var l1 = 2 * c1 + 1, r1 = l1 + 1, m1 = c1;
            if(l1 < hN && hK[l1] < hK[m1]) m1 = l1;
            if(r1 < hN && hK[r1] < hK[m1]) m1 = r1;
            if(m1 === c1) break;
            var ti = hI[m1], tk = hK[m1]; hI[m1] = hI[c1]; hK[m1] = hK[c1]; hI[c1] = ti; hK[c1] = tk; c1 = m1;
          }
        }
        return top;
      }
      //Seed each flowing cell that stands above a dry neighbour's ground with that
      //neighbour's ground + one step. Only ground OUTSIDE every channel disc is an edge: a
      //dry cell inside one stands above its own cross-section's surface, and is lower than
      //the section upstream of it only because levels step down the reach one cell at a time
      //(counting those flattened half of island-sholes' creek cells into 4 cm films).
      //Ground DOWNSTREAM along the flow is not an edge either: water lower there is the reach
      //descending (or a fall's foot, 18 m under the lip), and the water goes on to it.
      var eD = new Float32Array(n).fill(Infinity);      //metres from the seeding edge
      var rampMaxM = P.edgeRampMaxM;
      for(i = 0; i < n; i++){
        if(!flex(i)) continue;
        var ex = i % w, ey = (i - ex) / w, seed = Infinity;
        var fcx = 0, fcy = 0, cN = nearC[i] >= 0 ? nearC[i] : -1;
        if(cN >= 0 && down[cN] >= 0){
          fcx = (down[cN] % w) - (cN % w); fcy = ((down[cN] - down[cN] % w) / w) - ((cN - cN % w) / w);
          var fl = Math.sqrt(fcx * fcx + fcy * fcy); fcx /= fl; fcy /= fl;
        }
        for(k = 0; k < 8; k++){
          var exx = ex + _NB[k][0], eyy = ey + _NB[k][1];
          if(exx < 0 || exx >= w || eyy < 0 || eyy >= h) continue;
          var ej = eyy * w + exx;
          if(wl[ej] >= 0 || nearC[ej] >= 0 || g[ej] >= wl[i] - epsN) continue;
          if((_NB[k][0] * fcx + _NB[k][1] * fcy) / _NB[k][2] >= 0.5) continue;
          var cand = g[ej] + slopeCellN * _NB[k][2];
          if(cand < seed) seed = cand;
        }
        if(seed < U[i]){ U[i] = seed; eD[i] = spacing; upush(i, seed); }
      }
      while(hN > 0){
        var uc0 = upop(), uk = U[uc0];
        var ux0 = uc0 % w, uy0 = (uc0 - ux0) / w;
        for(k = 0; k < 8; k++){
          var uxx = ux0 + _NB[k][0], uyy = uy0 + _NB[k][1];
          if(uxx < 0 || uxx >= w || uyy < 0 || uyy >= h) continue;
          var uj2 = uyy * w + uxx;
          if(!flex(uj2)) continue;
          //Across the flow, never back up it: a disc overhanging a fall's lip seeded the ramp
          //below the brink, and it walked 6 m upstream, thinning the creek to 9 cm there.
          var cU = nearC[uj2];
          if(cU >= 0 && down[cU] >= 0){
            var fux = (down[cU] % w) - (cU % w), fuy = ((down[cU] - down[cU] % w) / w) - ((cU - cU % w) / w);
            if((-_NB[k][0] * fux - _NB[k][1] * fuy) / (_NB[k][2] * Math.sqrt(fux * fux + fuy * fuy)) >= 0.5) continue;
          }
          var nd = eD[uc0] + spacing * _NB[k][2];
          if(nd > rampMaxM) continue;
          var nk = uk + slopeCellN * _NB[k][2];
          if(nk < U[uj2]){ U[uj2] = nk; eD[uj2] = nd; upush(uj2, nk); }
        }
      }
      var edgeLowered = 0;
      for(i = 0; i < n; i++){
        if(!(U[i] < wl[i])) continue;
        var nl = Math.max(U[i], g[i] + filmN);
        if(nl < wl[i]){ wl[i] = nl; edgeLowered++; }
      }

      //--- 6. finalize fields: ponds/ocean fill in depth, zero velocity ------------
      if(onProgress) onProgress(0.85, 'fields');
      var depth = new Float32Array(n);
      var wetCells = 0;
      for(i = 0; i < n; i++){
        //A cell a disc's velocity reached but whose nearest centreline left it dry.
        if(wl[i] < 0){ velX[i] = 0; velZ[i] = 0; energy[i] = 0; type[i] = 0; continue; }
        var dM = (wl[i] - g[i]) * vScale;
        if(dM <= 0){ wl[i] = -1; velX[i] = 0; velZ[i] = 0; energy[i] = 0; type[i] = 0; continue; }
        depth[i] = dM; wetCells++;
        if(body[i] >= 0){
          //Still water: exact zeros (the contract's bit-exact-still clause starts here).
          velX[i] = 0; velZ[i] = 0; energy[i] = 0;
          type[i] = bodies[body[i]].kind === 'ocean' ? P.typeOcean : P.typeLake;
        }
      }

      //--- 6b. the velocity carries the discharge -------------------------------------------
      //Manning sets a centre's speed for a w × d rectangle, but the section that ships is the
      //real one: narrower where the ground rises inside the disc, shallower toward the banks,
      //and the speed fades toward them too. Summed across, depth × speed carried 30-60% of Q
      //(falls-lab, 2026-09-22), and a consumer reading the water (a-water's waterfall jet) got a
      //fraction of the flow. Rescale each centre's cells so its cross-section carries its Q:
      //the cells a centre owns are one D8 step of channel, so their Σ depth·speed·cell area
      //over that step length is the flux through it.
      var fluxC = new Float32Array(n), stepC = new Float32Array(n);
      for(i = 0; i < n; i++){
        var oc = stampC[i];
        if(oc < 0 || depth[i] <= 0 || body[i] >= 0) continue;
        fluxC[oc] += depth[i] * Math.sqrt(velX[i] * velX[i] + velZ[i] * velZ[i]) * spacing * spacing;
      }
      for(i = 0; i < n; i++){
        var oc2 = stampC[i];
        if(oc2 < 0 || depth[i] <= 0 || body[i] >= 0 || !(fluxC[oc2] > 0)) continue;
        if(!stepC[oc2]){
          var dO2 = down[oc2];
          var ddx2 = (dO2 % w) - (oc2 % w), ddy2 = ((dO2 - dO2 % w) / w) - ((oc2 - oc2 % w) / w);
          stepC[oc2] = spacing * ((ddx2 !== 0 && ddy2 !== 0) ? 1.41421356 : 1);
        }
        var sc = Q[oc2] / (fluxC[oc2] / stepC[oc2]);
        sc = Math.min(Math.max(sc, P.velocityFluxScaleMin), P.velocityFluxScaleMax);
        velX[i] *= sc; velZ[i] *= sc;
      }

      //--- 6c. carved fall sites carry the water they were cut for (opts.fallSites) --------
      var siteWater = (opts.fallSites && opts.fallSites.length)
        ? _stampFallSiteWater(opts.fallSites, g, wl, depth, velX, velZ, energy, type, body, bodies, w, h, spacing, vScale, P) : 0;

      //oceanDry: cells that LOOK like sea by height (ground below sea level) but are
      //NOT ocean — painted Dry Zones, bays dammed off by them, and sub-sea lake/river
      //surfaces. The editor's sea-level plane (which stands in for the ocean body)
      //cuts alpha holes over exactly these, so "below sea level but no ocean" reads
      //true in the viewport. Null when there's no sea level.
      var oceanDry = null;
      if(seaLevel != null){
        oceanDry = new Uint8Array(n);
        for(i = 0; i < n; i++){
          if(g[i] >= seaLevel) continue;
          if(body[i] >= 0 && bodies[body[i]].kind === 'ocean') continue;
          oceanDry[i] = 1;
        }
      }

      //--- 7. waterfall segments: merge consecutive fall cells along the flow ------
      if(onProgress) onProgress(0.92, 'waterfalls');
      var waterfalls = [];
      var inSeg = new Uint8Array(n), segOf = new Int32Array(n).fill(-1), segCells = [];
      //Walk in `order` (upstream first), so the first cell of a run met is its HEAD. A row-major
      //scan started runs mid-face wherever the water flowed toward −x or −y: the lower piece
      //became a fall of its own and the upper one ended on it, stacked falls or two pieces each
      //culled under waterfallMinDropM.
      var fallReachM = function(c){ return Math.max(4, fallW[c] || 0); };
      for(k = 0; k < n; k++){
        i = order[k];
        if(!isFall[i] || inSeg[i]) continue;
        var run7 = fallRun(i, inSeg);
        var top = run7.top, bot = run7.bot, cur = run7.cur, widthSum = run7.widthSum, count = run7.count, qMax = run7.qMax;
        segCells = run7.cells;
        //A strand that went over the same lip beside another fall and ran into it partway down
        //the face is that fall's water (Q accumulates downstream, so it already carries it); its
        //own "foot" is a cell on the cliff. Emitted, it drew a short sheet stopping in mid-air
        //beside the real one (sunken-shores, 2026-10-25). One from a lip of its own, further
        //off, is a fall of its own that meets the other on the way down; it stays.
        if(cur >= 0 && segOf[cur] >= 0){
          var own = waterfalls[segOf[cur]], ox7 = top % w - own.cx0, oy7 = (top - top % w) / w - own.cy0;
          if(Math.sqrt(ox7 * ox7 + oy7 * oy7) * spacing <= 0.5 * (widthSum / count + own.widthM) + fallMergeGapM) continue;
        }
        var botEnd = run7.botEnd, dropMSeg = run7.dropM;
        if(!run7.keep) continue;
        //The way the water goes over: the chord of the flow path from fallReachM above the lip
        //to as far below the foot, so it reads the reach, not one D8 step (8 directions, and
        //jittered by routeWander). Upstream follows the strongest inflow.
        var reachC = Math.max(1, Math.ceil(fallReachM(top) / spacing));
        var upC = top, dnC = botEnd;
        for(var st7 = 0; st7 < reachC; st7++){
          var ux7 = upC % w, uy7 = (upC - ux7) / w, bestU = -1, bestQ = -1;
          for(var k7 = 0; k7 < 8; k7++){
            var vx7 = ux7 + _NB[k7][0], vy7 = uy7 + _NB[k7][1];
            if(vx7 < 0 || vx7 >= w || vy7 < 0 || vy7 >= h) continue;
            var v7 = vy7 * w + vx7;
            if((down[v7] === upC || down2[v7] === upC) && Q[v7] > bestQ){ bestQ = Q[v7]; bestU = v7; }
          }
          if(bestU < 0) break;
          upC = bestU;
        }
        for(st7 = 0; st7 < reachC && down[dnC] >= 0; st7++) dnC = down[dnC];
        var nx7 = (dnC % w) - (upC % w), ny7 = ((dnC - dnC % w) / w) - ((upC - upC % w) / w);
        var nl7 = Math.sqrt(nx7 * nx7 + ny7 * ny7);
        if(nl7 < 1e-6){ nx7 = (botEnd % w) - (top % w); ny7 = ((botEnd - botEnd % w) / w) - ((top - top % w) / w); nl7 = Math.sqrt(nx7 * nx7 + ny7 * ny7) || 1; }
        //...unless the creek TURNS at the lip. A creek running across a hillside that drops
        //straight down it reads a chord along the creek, 60-90° off where the water actually
        //goes: a-water launched the sheet along the creek and it had to curl round, up and over,
        //to reach a foot off to its side (Dante, 2026-11-26: "shoot up and bend before coming
        //down"). Past fallHeadingMaxTurnDeg, head by the fall's own run, lip to foot.
        var rx7 = (botEnd % w) - (top % w), ry7 = ((botEnd - botEnd % w) / w) - ((top - top % w) / w);
        var rl7 = Math.sqrt(rx7 * rx7 + ry7 * ry7);
        if(rl7 >= 1 && (nx7 * rx7 + ny7 * ry7) / (nl7 * rl7) < Math.cos(P.fallHeadingMaxTurnDeg * DEG2RAD)){
          nx7 = rx7; ny7 = ry7; nl7 = rl7;
        }
        waterfalls.push({
          cx0: top % w,    cy0: (top - top % w) / w,       h0: g[top],
          cx1: botEnd % w, cy1: (botEnd - botEnd % w) / w, h1: g[botEnd],
          widthM: widthSum / count, dischargeM3s: qMax, dropM: dropMSeg,
          nx: nx7 / nl7, ny: ny7 / nl7
        });
        for(var c7 = 0; c7 < segCells.length; c7++) segOf[segCells[c7]] = waterfalls.length - 1;
      }
      waterfalls = _mergeSideBySide(waterfalls, spacing, vScale, w, h, g);

      if(opts.fallSites && opts.fallSites.length) attachFallSites(waterfalls, opts.fallSites, spacing, { discharge: Q, w: w, h: h, minQ: P.waterfallMinDischargeM3s });
      if(onProgress) onProgress(1, 'done');
      return {
        level: wl, depth: depth, velX: velX, velZ: velZ, energy: energy, type: type,
        discharge: Q, oceanDry: oceanDry, bodies: bodies, waterfalls: waterfalls, w: w, h: h,
        //Routing byproducts for carveChannels (not part of the tile contract).
        down: down, order: order, body: body, down2: down2, frac2: frac2,
        spillForks: spillForks,
        stats: { wetCells: wetCells, riverCells: riverCells, maxDischarge: maxQ, forks: route.forks, spillForks: spillForks.length,
                 damsBreached: breachStats ? breachStats.breached : 0, breachCells: breachStats ? breachStats.cells : 0,
                 pocketCells: pocketCells, raisedPonds: raisedPonds, edgeLowered: edgeLowered,
                 siteWaterCells: siteWater }
      };
    }
  };

  //carveChannels(opts) — the channel bed the rivers of one solve would have cut.
  //  opts.grid/w/h/geom/params  exactly as passed to run() — the UNCARVED ground.
  //  opts.solve                 run()'s result on that same grid.
  //Returns { delta: Float32Array w·h (normalized height to ADD to the ground),
  //          stats: { riverCells, carvedCells, raisedCells, maxCutM, maxFillM } }.
  //
  //WHY. run() stamps each river as a disc of flat water per bed cell ON THE UNMODIFIED
  //ground: min(bed here, bed at the centre) + depth. Nothing ever cuts a channel, so a
  //creek is a film 0.15-0.35 m thick draped over the hillside. On a cross-slope its
  //level floats over the low bank, which draws hard polygon edges; on steep ground the
  //rendered terrain pokes through a film that thin. Real water sits in a bed it cut.
  //
  //WHAT. The ORIGINAL ground along each reach becomes the water surface, and the bed is
  //cut one channel depth below it. Re-running run() on ground + delta then stamps
  //level = bed + depth = that surface, with the waterline where the carved bank rises
  //through it, so the carve is a fixed point of the solve, not something that deepens
  //every time it runs (callers subtract their previous delta before re-carving).
  //  1. The surface along each reach: the ground, smoothed along the flow path (fall
  //     cells keep their step), made non-increasing downstream, so the creek trenches
  //     through a rise up to carveMaxCutM (3 m); past that it follows the ground and the
  //     pit behind the rise becomes a lake in the re-solve. Each disc cuts at most
  //     carveEdgeMarginM deeper than its centre.
  //  2. Hydraulics as run(): width widthK·√Q, Manning depth on the smoothed slope; the
  //     centreline bed (surface − depth) is then made non-increasing downstream.
  //  3. Per river cell, a disc: inside half the width a bed at full depth out to 60%
  //     of it, rising smoothly to the surface at the edge; then a bank band whose lip stands
  //     carveFreeboardM above the surface and blends back to the ground. Beds from all
  //     discs combine by min and win over banks; banks combine by max and only ever
  //     raise, by at most carveMaxFillM. Lakes and the ocean are never touched.
  //  4. (opts.sources, carveSourcePool) a spring pool at each source; see the DEFAULTS note.
  //
  //Two optional inputs come from WaterCarveLoop, which reruns this with what the shallow-water
  //pass found (D8 alone never sets them):
  //  opts.sources       [{cx, cy, discharge}] — the solve's intents, for the spring pools.
  //  opts.extraReaches  [{cells: [i, …], Q}] — side channels to carve as well: consecutive cells
  //                     downstream, the last one where it ends (sea, lake or another channel,
  //                     not carved itself), carrying Q m³/s. The solve's arrays are not mutated.
  //The result also carries `channelMask` (Uint8Array w·h, 1 = a bed was stamped here: the
  //channels and pools the loop measures spill against).
  function carveChannels(opts){
    var w = opts.w | 0, h = opts.h | 0, g = opts.grid, S = opts.solve;
    if(!g || !S || !S.down || !S.order || !S.body) throw new Error('[WaterSolve] carveChannels needs grid + a run() result (down/order/body)');
    var geom = opts.geom || {};
    var spacing = geom.spacingWorld || 1, vScale = geom.vScale || 1;
    if(vScale <= 1e-6) vScale = 1;
    var P = _mergeParams(opts.params, geom);
    var n = w * h, i, j, k;
    var down = S.down, order = S.order, body = S.body, Q = S.discharge;
    var delta = new Float32Array(n);
    var channelMask = new Uint8Array(n);
    var stats = { riverCells: 0, carvedCells: 0, raisedCells: 0, maxCutM: 0, maxFillM: 0,
                  extraCells: 0, pools: 0 };

    var isR = new Uint8Array(n);
    for(i = 0; i < n; i++){
      if(Q[i] >= P.minRiverDischarge && body[i] < 0 && down[i] >= 0){ isR[i] = 1; stats.riverCells++; }
    }
    //Side channels: river cells of their own, with their own routing and discharge, on COPIES
    //of the solve's arrays. A reach that runs into an existing river stops being new there;
    //D8's routing wins on the cells it already owns.
    var extra = opts.extraReaches || [], isX = null;
    if(extra.length){
      down = Int32Array.from(down); Q = Float32Array.from(Q);
      isX = new Uint8Array(n);
      for(var e = 0; e < extra.length; e++){
        var rc = extra[e].cells, qx = extra[e].Q;
        if(!rc || rc.length < 2 || !(qx >= P.minRiverDischarge)) continue;
        for(k = 0; k < rc.length - 1; k++){
          i = rc[k];
          if(isR[i] || body[i] >= 0) continue;
          isR[i] = 1; isX[i] = 1; down[i] = rc[k + 1]; Q[i] = qx;
          stats.riverCells++; stats.extraCells++;
        }
      }
    }
    if(!stats.riverCells) return { delta: delta, stats: stats, channelMask: channelMask, fallSites: [], spillForks: [] };
    //Push `fn(i)` down every river cell upstream-first. D8's `order` is exactly that for its own
    //cells, but a side channel's cells sit in it wherever their filled height put them, so the
    //side channels are walked again in their own order, and D8's cells once more after that,
    //because a side channel can lower the cell it joins.
    var walkDown = function(fn){
      for(k = 0; k < n; k++){ var c = order[k]; if(isR[c]) fn(c); }
      if(!isX) return;
      for(var r = 0; r < extra.length; r++){
        var cs = extra[r].cells || [];
        for(var q = 0; q < cs.length; q++) if(isX[cs[q]]) fn(cs[q]);
      }
      for(k = 0; k < n; k++){ var c2 = order[k]; if(isR[c2] && !isX[c2]) fn(c2); }
    };

    //Main upstream neighbour of each river cell (the one carrying the most discharge).
    var up = new Int32Array(n).fill(-1);
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      j = down[i];
      if(j >= 0 && isR[j] && (up[j] < 0 || Q[i] > Q[up[j]])) up[j] = i;
    }
    var stepOf = function(a, b){
      var ax = a % w, bx = b % w;
      return (ax !== bx && (a - ax) !== (b - bx)) ? spacing * 1.41421356 : spacing;
    };
    var slopeFallTan = Math.tan(P.waterfallSlopeDeg * DEG2RAD);
    var isFall = new Uint8Array(n);
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      var dropFM = (g[i] - g[down[i]]) * vScale;
      if(_isFallStep(g, down, i, down[i], w, h, spacing, vScale, dropFM, stepOf(i, down[i]), slopeFallTan)) isFall[i] = 1;
    }

    //1. the surface along each reach
    var surf = new Float32Array(n), tmp = new Float32Array(n);
    for(i = 0; i < n; i++) surf[i] = g[i];
    for(var pass = 0; pass < P.carveSmoothPasses; pass++){
      for(i = 0; i < n; i++){
        if(!isR[i]){ tmp[i] = surf[i]; continue; }
        var dn = down[i], upc = up[i];
        //a fall keeps its step: neither it nor its neighbours average across it
        if(isFall[i] || (upc >= 0 && isFall[upc])){ tmp[i] = surf[i]; continue; }
        var sU = upc >= 0 ? surf[upc] : surf[i];
        var sD = isR[dn] ? surf[dn] : surf[i];
        tmp[i] = 0.25 * sU + 0.5 * surf[i] + 0.25 * sD;
      }
      var sw = surf; surf = tmp; tmp = sw;
    }
    var maxCutN = P.carveMaxCutM / vScale;
    //1b. steep chutes become steps. Fast water on a face past carveStepSlopeDeg cuts it into a
    //staircase of falls and pools (Dante, 2026-09-22: "nature abhors those"); a heightfield
    //creek on a 35-53° face is also exactly what cannot be drawn (island-sholes' steep island).
    //Along each steep run the surface is quantized DOWN to carveStepHeightM steps below the
    //run's top: a sheer drop, then a flat tread to where the ground reaches that level. It only
    //ever cuts, never more than one step below the ground, and every step is a fall in the
    //re-solve (a step ≥ waterfallMinDropM).
    var stepCut = null;                         //cells lowered to a step's tread
    if(P.carveStepChutes){
      var stepTan = Math.tan(P.carveStepSlopeDeg * DEG2RAD), stepN = P.carveStepHeightM / vScale;
      var steep = new Uint8Array(n);
      for(i = 0; i < n; i++){
        if(!isR[i]) continue;
        var s1 = down[i], s2 = (s1 >= 0 && isR[s1] && down[s1] >= 0) ? down[s1] : s1;
        if(s1 < 0 || s2 === i) continue;
        var dxs = (s2 % w) - (i % w), dys = ((s2 - s2 % w) / w) - ((i - i % w) / w);
        var dist = Math.sqrt(dxs * dxs + dys * dys) * spacing;
        //A cell that already drops a full step in one go is a fall as it stands (A's sheer
        //18 m face): stepping it would only dig its foot a step deeper.
        if(surf[i] - surf[s1] >= stepN) continue;
        if(dist > 0 && (surf[i] - surf[s2]) * vScale / dist > stepTan) steep[i] = 1;
      }
      var stepped = 0;
      stepCut = new Uint8Array(n);
      var runCells = [];
      for(i = 0; i < n; i++){
        if(!steep[i] || (up[i] >= 0 && steep[up[i]])) continue;   //a run's top
        //The run: its steep cells, then the foot (the first cell past them). The drop from
        //top to foot is split EVENLY into steps near carveStepHeightM, so the last tread lands
        //on the foot. (Rounding every cell down to whole steps left the last tread up to a step
        //below the foot, and the bed's never-rise-downstream rule then dragged 90 m of creek
        //below D's staircase down with it, swallowing the next chute.)
        runCells.length = 0;
        var cur = down[i], guard = 0;
        while(cur >= 0 && isR[cur] && steep[cur] && guard++ < n){ runCells.push(cur); cur = down[cur]; }
        var foot = (cur >= 0 && isR[cur]) ? surf[cur] : (runCells.length ? surf[runCells[runCells.length - 1]] : surf[i]);
        var top = surf[i], drop = top - foot;
        if(drop < 0.5 * stepN) continue;
        //A run that ends at a sheer drop is the rounded brink of a FALL, not a chute: stepped,
        //it cut a tread 2 m deep just behind A's lip (falls-lab, 2026-09-23). Nor is a run of
        //under two cells a chute.
        if(runCells.length < 2) continue;
        if(cur >= 0 && down[cur] >= 0 && (surf[cur] - surf[down[cur]]) >= stepN) continue;
        //Every disc within reach below the step must stay below it too: the foot's and the
        //next few cells' discs reached back and trimmed D's 35° lip by 0.9 m, under a fall.
        var reachCells = Math.ceil((0.5 * _riverWidthM(Q[i], P, spacing) + Math.max(2 * spacing, P.carveBankK * _riverWidthM(Q[i], P, spacing))) / spacing);
        for(var fc = cur, fk = 0; fc >= 0 && isR[fc] && fk <= reachCells; fc = down[fc], fk++){
          if(!stepCut[fc]) stepCut[fc] = 2;
        }
        var nSteps = Math.max(1, Math.round(drop / stepN)), hStep = drop / nSteps;
        for(var rk = 0; rk < runCells.length; rk++){
          var c = runCells[rk];
          var lvl = top - Math.ceil((top - surf[c]) / hStep - 1e-6) * hStep;
          if(lvl < foot) lvl = foot;
          if(lvl < surf[c]){ surf[c] = lvl; stepped++; }
          stepCut[c] = 1;
        }
      }
      stats.steppedCells = stepped;
    }
    //A spill fork's water leaves its pond at the pond's level, so its notch is cut down to it.
    var forks = S.spillForks || [];
    for(k = 0; k < forks.length; k++){
      var c0 = forks[k].chain[forks[k].start || 0], ci0 = c0 ? c0[1] * w + c0[0] : -1;
      if(ci0 >= 0 && isR[ci0] && surf[ci0] > forks[k].level) surf[ci0] = forks[k].level;
    }
    walkDown(function(c){
      var dj = down[c];
      if(isR[dj] && surf[dj] > surf[c]) surf[dj] = surf[c];
    });
    for(i = 0; i < n; i++){
      if(isR[i] && surf[i] < g[i] - maxCutN) surf[i] = g[i] - maxCutN;
    }
    //1d. INCISION: the river runs BELOW the land, the way game rivers are cut (a channel profile
    //sunk into the terrain, its walls framing the water). With the surface AT the old ground the
    //channel was one water depth deep, 15-30 cm under a 15 cm bank; the 1 m height tiles blurred
    //that to a dish, and on checkerboard-islands' flattened outlet shelf the creek wandered across
    //it in strands, 44% of its texels under 10 cm (2026-12-17). The surface drops by
    //carveIncisionK x the river's width (at most carveIncisionMaxM), easing in below a fall or a
    //channel's head.
    //Uniform along a reach (width only grows downstream), so the surface stays non-increasing.
    if(P.carveIncisionK > 0 && P.carveIncisionMaxM > 0){
      var lipD = new Uint8Array(n);                //1: the reach runs on into a fall (not the sea or a lake)
      for(var oi = n - 1; oi >= 0; oi--){
        var oc = order[oi], od = down[oc];
        if(!isR[oc]) continue;
        //(a fall or a cut step is a mouth too: its lip and approach keep their height, so the
        //site above it is carved the same as without incision; the creek sinks again below)
        var lipHere = isFall[oc] || (stepCut && stepCut[oc]);
        var toBody = od < 0 || body[od] >= 0;
        lipD[oc] = lipHere ? 1 : ((toBody || !isR[od]) ? 0 : lipD[od]);
      }
      //...and the distance DOWN from the last fall above: a site plans its pool and the next
      //approach from the creek below its foot, so the incision eases back in there too.
      //A channel's HEAD (a spring, a lake's outlet: no river cell above) counts as such a start
      //too, so a spring pool keeps its level and a lake outlet does not cut back into the rim.
      //(A fork's second arm is fed through down2, not down: not a head. Started at 0 it stayed
      //uncut while the main arm sank, and the re-solve sent all the water down the main arm.)
      var fallD = new Float32Array(n).fill(Infinity), fed2 = new Uint8Array(n), D2 = S.down2;
      if(D2) for(i = 0; i < n; i++) if(isR[i] && D2[i] >= 0) fed2[D2[i]] = 1;
      for(i = 0; i < n; i++) if(isR[i] && up[i] < 0 && !fed2[i]) fallD[i] = 0;
      walkDown(function(c){
        var dj = down[c];
        if(!isR[dj]) return;
        var fromC = (isFall[c] || (stepCut && stepCut[c])) ? stepOf(c, dj) : fallD[c] + stepOf(c, dj);
        if(fromC < fallD[dj]) fallD[dj] = fromC;
      });
      var incMaxN = P.carveIncisionMaxM / vScale, incOf = new Float32Array(n);
      for(i = 0; i < n; i++){
        if(!isR[i]) continue;
        var wInc = _riverWidthM(Q[i], P, spacing);
        var fallLen = Math.max(4 * spacing, P.carveIncisionFallWidths * wInc);
        //A reach that ends at a fall is not incised: the surface never rises downstream, so the
        //incision cannot ease out before a lip, and the site's lip and approach would sink with it
        //(the fall-site checks: shorter plunges, gorges, a staircase that re-plans).
        //(No easing toward the sea or a lake: the surface never rises downstream, so an easing
        //there is undone by the walk below and the cut cap turns it into a step, a bare fall at
        //the mouth. The body takes the incised creek as it is.)
        var ease = lipD[i] ? 0 : 1;
        if(fallD[i] < Infinity) ease = Math.min(ease, fallD[i] / fallLen);
        incOf[i] = Math.min(incMaxN, P.carveIncisionK * wInc / vScale) * ease;
        surf[i] -= incOf[i];
      }
      walkDown(function(c){
        var dj = down[c];
        if(isR[dj] && surf[dj] > surf[c]) surf[dj] = surf[c];
      });
      //...and the cut cap still holds (plus the incision itself): behind a rise taller than
      //carveMaxCutM the surface follows the ground, as above, rather than trenching to the pit.
      for(i = 0; i < n; i++){
        if(isR[i] && surf[i] < g[i] - maxCutN - incOf[i]) surf[i] = g[i] - maxCutN - incOf[i];
      }
    }

    //2. hydraulics per river cell, then a centreline bed that never rises downstream.
    //Manning depth grows where a steep reach flattens, so surface − depth alone dips
    //below the bed just upstream: a pit, which the next solve fills as a little lake
    //(island-sholes grew 35 pockets along the long-island creek that way). Lower each
    //cell's bed to at most its upstream neighbour's; the depth there grows to match.
    var widthOf = new Float32Array(n), bedC = new Float32Array(n), bedFloor = new Float32Array(n);
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      var slope = _reachSlope(surf, down, i, w, spacing, vScale, P.reachSlopeCells, P.minChannelSlope);
      var wM = _riverWidthM(Q[i], P, spacing);
      var dM = Math.pow(Q[i] * P.manningN / (wM * Math.sqrt(slope)), 0.6);
      if(dM < P.minRiverDepthM) dM = P.minRiverDepthM;
      widthOf[i] = wM;
      bedC[i] = surf[i] - dM / vScale;
      bedFloor[i] = g[i] - maxCutN - dM / vScale;
    }
    var minDropN = P.carveMinSlope / vScale;
    walkDown(function(c){
      var dj = down[c];
      if(!isR[dj]) return;
      var capJ = bedC[c] - minDropN * stepOf(c, dj);
      //...but never deeper than the cut limit: behind a taller rise the bed rises with the
      //ground, and the pit it leaves becomes a lake in the re-solve.
      if(capJ < bedFloor[dj]) capJ = bedFloor[dj];
      if(bedC[dj] > capJ) bedC[dj] = capJ;
    });
    //The level the NEXT run() will stamp on this bed: bed + Manning depth on the bed's
    //own slope along the flow, measured the way run() measures it (to the downstream
    //cell's ground, which is that cell's bed when it is a river cell). The channel and
    //its banks are built to this level, so the re-solve lands on it instead of doming
    //wherever the bed and the smoothed surface disagree about the slope.
    var levelC = new Float32Array(n);
    var bedAlong = new Float32Array(n);
    for(i = 0; i < n; i++) bedAlong[i] = isR[i] ? bedC[i] : g[i];
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      //run() will measure this on the carved ground, whose channel centres are these beds.
      var bedSlope = _reachSlope(bedAlong, down, i, w, spacing, vScale, P.reachSlopeCells, P.minChannelSlope);
      var dBed = Math.pow(Q[i] * P.manningN / (widthOf[i] * Math.sqrt(bedSlope)), 0.6);
      if(dBed < P.minRiverDepthM) dBed = P.minRiverDepthM;
      levelC[i] = bedC[i] + dBed / vScale;
    }

    //1e. THE RUN-OUT. A fall that lands a few metres from the sea left a shelf between the two: a
    //pool, a sill behind it, then a second steep descent to the water. The creek over that descent is
    //steeper than a surface may be beside a fall (a-water leaves it to the sheet), so nothing drew it,
    //and the river ended at the pool (checkerboard-islands, both falls, 2026-12-17). Dante: "they'd
    //just flow over the edge with a single waterfall each". So from each mouth back up to the first
    //fall within reach, the bed is one line rising carveRunoutSlope from just over the body's level,
    //and the fall takes the whole drop. Every river arm has its own mouth, so a split river grades
    //each arm on its own.
    if(P.carveRunoutM > 0){
      var bodiesR = S.bodies || [], runCut = P.carveRunoutMaxCutM / vScale;
      for(i = 0; i < n; i++){
        if(!isR[i]) continue;
        var mb = body[down[i]] >= 0 ? bodiesR[body[down[i]]] : null;
        if(!mb || mb.auto) continue;
        var reachR = Math.max(P.carveRunoutM, P.carveRunoutWidths * widthOf[i]);
        var runC = [], runS = [], cu = i, dU2 = 0, hitFall = false;
        while(cu >= 0 && dU2 <= reachR){
          //(a steep step too low to be a fall, the shelf's own edge at the shore, is graded through)
          if(isFall[cu] || (stepCut && stepCut[cu] === 1)){
            var tf = cu;
            while(up[tf] >= 0 && (isFall[up[tf]] || (stepCut && stepCut[up[tf]] === 1))) tf = up[tf];
            if((g[tf] - g[down[cu]]) * vScale >= P.waterfallMinDropM){ hitFall = true; break; }
          }
          runC.push(cu); runS.push(dU2);
          if(up[cu] >= 0) dU2 += stepOf(up[cu], cu);
          cu = up[cu];
        }
        if(!hitFall) continue;
        var tooDeep = false, lineN = function(d){ return mb.level + (0.08 + P.carveRunoutSlope * d) / vScale; };
        for(k = 0; k < runC.length && !tooDeep; k++) if(bedC[runC[k]] - lineN(runS[k]) > runCut) tooDeep = true;
        if(tooDeep) continue;
        for(k = 0; k < runC.length; k++){
          var rcC = runC[k], lnR = lineN(runS[k]);
          if(!(bedC[rcC] > lnR)) continue;
          var dRun = Math.max(P.minRiverDepthM, Math.pow(Q[rcC] * P.manningN / (widthOf[rcC] * Math.sqrt(P.carveRunoutSlope)), 0.6));
          bedC[rcC] = lnR; levelC[rcC] = lnR + dRun / vScale;
          stats.runoutCells = (stats.runoutCells || 0) + 1;
        }
      }
    }

    //1c. FALL SITES: each fall run becomes a canonical site (see _carveFallSites). They override
    //the discs inside their footprint, so the stamp below skips centres a site owns.
    var FS = P.carveFallSites ? _carveFallSites({
      w: w, h: h, g: g, spacing: spacing, vScale: vScale, P: P, isR: isR, isFall: isFall,
      steep: (typeof steep !== 'undefined') ? steep : null, down: down, up: up, order: order, Q: Q,
      body: body, bodies: S.bodies || [], bedC: bedC, widthOf: widthOf
    }) : null;
    if(FS){ stats.fallSites = FS.sites.length; stats.fallSitesSkipped = FS.skipped; stats.fallSiteSkips = FS.skips; stats.fallSitesBasic = FS.basic || 0; }

    //2b. DEEPER, WHERE NO BANK CAN HOLD IT. A bank is raised at most carveMaxBankFillM. Along a
    //steep side-slope the ground beside the channel falls away faster than that, the bank lip
    //stood under the water, and the re-solve's river poured over it and down the slope: a fall no
    //site was made for (sunken-shores fall 14, 2026-10-25, decided with Dante: cut deeper rather
    //than build higher). Each river cell short of a bank at its edge is lowered by the shortfall
    //(up to carveDeepenMaxM); the reach below stays monotone, and the reach above eases down to it
    //no steeper than carveDeepenEaseK x the fall slope, so the deepening is not a step of its own.
    if(P.carveDeepenMaxM > 0){
      var bankCapN = P.carveMaxBankFillM / vScale, deepMaxN = P.carveDeepenMaxM / vScale, fbDN = P.carveFreeboardM / vScale;
      var lowered = new Uint8Array(n), anyLow = false;
      for(i = 0; i < n; i++){
        //(falls and chutes are the sites' and the staircases' own business)
        if(!isR[i] || (FS && FS.own[i]) || isFall[i] || (stepCut && stepCut[i]) || down[i] < 0) continue;
        var hM = 0.5 * widthOf[i], rIn = hM + 1.5 * spacing, rCd = Math.ceil(rIn / spacing);
        var cxd = i % w, cyd = (i - cxd) / w, short = 0;
        //ACROSS the flow only: down the reach the ground is meant to be lower
        var fdx = (down[i] % w) - cxd, fdy = ((down[i] - down[i] % w) / w) - cyd, fdl = Math.sqrt(fdx * fdx + fdy * fdy) || 1;
        fdx /= fdl; fdy /= fdl;
        for(var yd = Math.max(0, cyd - rCd); yd <= Math.min(h - 1, cyd + rCd); yd++){
          for(var xd = Math.max(0, cxd - rCd); xd <= Math.min(w - 1, cxd + rCd); xd++){
            var rd = Math.sqrt((xd - cxd) * (xd - cxd) + (yd - cyd) * (yd - cyd)) * spacing;
            if(rd <= hM || rd > rIn) continue;
            if(Math.abs((xd - cxd) * fdx + (yd - cyd) * fdy) > 0.75) continue;
            var jd = yd * w + xd;
            if(body[jd] >= 0 || isR[jd]) continue;
            var sh = (levelC[i] + fbDN) - (g[jd] + bankCapN);
            if(sh > short) short = sh;
          }
        }
        if(short > 0){
          if(short > deepMaxN) short = deepMaxN;
          bedC[i] -= short; levelC[i] -= short; lowered[i] = 1; anyLow = true;
          //(the cell itself may go past the plain cut limit, it is cut INTO a side-slope; what
          //spreads up and down the reach from it may not, or it trenched through rises: "trench
          //small, lake big", check-carve's ridge)
        }
      }
      if(anyLow){
        walkDown(function(c){
          var dj = down[c];
          if(!isR[dj] || (FS && FS.own[dj]) || !lowered[c]) return;
          var capD = levelC[c] - minDropN * stepOf(c, dj);
          if(levelC[dj] > capD){ var dd = Math.min(levelC[dj] - capD, Math.max(0, bedC[dj] - bedFloor[dj])); if(dd > 0){ levelC[dj] -= dd; bedC[dj] -= dd; lowered[dj] = 1; } }
        });
        var easeN = P.carveDeepenEaseK * Math.tan(P.waterfallSlopeDeg * DEG2RAD) / vScale;
        for(var kd = n - 1; kd >= 0; kd--){
          var u = order[kd], du = u >= 0 ? down[u] : -1;
          if(u < 0 || !isR[u] || du < 0 || !lowered[du] || (FS && FS.own[u])) continue;
          var capU = levelC[du] + easeN * stepOf(u, du);
          if(levelC[u] > capU){ var du2 = Math.min(levelC[u] - capU, Math.max(0, bedC[u] - bedFloor[u])); if(du2 > 0){ levelC[u] -= du2; bedC[u] -= du2; lowered[u] = 1; } }
        }
        for(i = 0; i < n; i++) if(lowered[i]) stats.deepenedCells = (stats.deepenedCells || 0) + 1;
      }
    }

    //3. stamp beds and banks
    var depthCapN = 0;                         //deepest channel stamped (normalized)
    var bed = new Float32Array(n).fill(Infinity);
    //Per cell, the deepest cut any disc covering it may make: that disc's own centre cut
    //plus carveEdgeMarginM. A disc at the foot of a fall reaches back up the fall face with
    //the foot's low bed; measured against the ground there, that cut is metres deeper than
    //the centre's, and the cap keeps the face. Through a rise in a reach the neighbours'
    //ground is close to the centre's, so the trench carries through.
    var cutCap = new Float32Array(n);
    var edgeMarginN = P.carveEdgeMarginM / vScale;
    var bank = new Float32Array(n).fill(-Infinity);
    var fbN = P.carveFreeboardM / vScale;
    var bedFlatK = Math.min(0.97, Math.max(0, P.carveBedFlatK));
    for(i = 0; i < n; i++){
      if(!isR[i] || (FS && FS.own[i])) continue;
      var widthM = widthOf[i];
      var depthN = levelC[i] - bedC[i];
      if(depthN > depthCapN) depthCapN = depthN;
      var halfM = widthM * 0.5;
      var bankM = Math.max(2 * spacing, P.carveBankK * widthM);
      var outerM = halfM + bankM;
      var rC = Math.ceil(outerM / spacing);
      var cx = i % w, cy = (i - cx) / w;
      //A tread's disc stays below its step: reaching back upstream it cut the approach down
      //by the full step (2.8 m of creek above falls-lab D's chute).
      var tdx = 0, tdy = 0;
      if(stepCut && stepCut[i]){ tdx = (down[i] % w) - cx; tdy = ((down[i] - down[i] % w) / w) - cy; }
      for(var y = cy - rC; y <= cy + rC; y++){
        if(y < 0 || y >= h) continue;
        for(var x = cx - rC; x <= cx + rC; x++){
          if(x < 0 || x >= w) continue;
          if((tdx || tdy) && ((x - cx) * tdx + (y - cy) * tdy) < -0.5) continue;
          var rM = Math.sqrt((x - cx) * (x - cx) + (y - cy) * (y - cy)) * spacing;
          if(rM > outerM) continue;
          j = y * w + x;
          if(body[j] >= 0) continue;
          if(rM <= halfM){
            var capHere = (g[i] - bedC[i]) + edgeMarginN;
            if(capHere > cutCap[j]) cutCap[j] = capHere;
            //Flat bed to carveBedFlatK of the half-width, then a short steep bank up to the
            //surface at the edge: the wet width stays the hydraulic width.
            var u = (rM / halfM - bedFlatK) / (1 - bedFlatK);
            u = u < 0 ? 0 : u;
            var b = levelC[i] - depthN * (1 - u * u * (3 - 2 * u));
            if(b < bed[j]) bed[j] = b;
          } else {
            var t = (rM - halfM) / bankM;
            t = t * t * (3 - 2 * t);
            var lip = (levelC[i] + fbN) * (1 - t) + g[j] * t;
            if(lip > bank[j]) bank[j] = lip;
          }
        }
      }
    }
    //4. spring pools. The shallow-water pass cannot pour a source into one cell (a point
    //cannot take 12.5 m³/s in a 0.02 s step), so it spreads the inflow over a disc of about
    //`want` cells, 2 mm a step each (WaterFVBake.solveBox). On a summit that disc sits on
    //ground falling away on every side, and the water leaves every way before it finds the
    //channel. The pool is that disc, sunk one channel depth below the source's own level and
    //banked all round; its channel's discs carve the outlet through the bank (beds win).
    var srcs = (P.carveSourcePool && opts.sources) || [];
    var lbmP = (opts.params && opts.params.lbm && typeof opts.params.lbm === 'object') ? opts.params.lbm : {};
    var dtEst = lbmP.dtEstS || 0.02, dhStep = lbmP.sourceDhPerStepM || 0.002;
    for(var si = 0; si < srcs.length; si++){
      var s0 = _cellIndex(srcs[si].cx, srcs[si].cy, w, h);
      if(s0 < 0 || body[s0] >= 0) continue;
      //the pool stands at the level of the first river cell at or just below the source
      var r0 = s0, hop = 0;
      while(r0 >= 0 && !isR[r0] && hop < 4){ r0 = down[r0]; hop++; }
      if(r0 < 0 || !isR[r0]) continue;
      var qS = srcs[si].discharge || Q[r0];
      var want = Math.ceil(qS * dtEst / (dhStep * spacing * spacing));
      var poolM = Math.max((Math.ceil(Math.sqrt(want / Math.PI)) + 1) * spacing, widthOf[r0] * 0.5, 2 * spacing);
      var lvlP = levelC[r0], depP = levelC[r0] - bedC[r0];
      //On a summit the ground outside falls away on every side, so the bank needs a flat crest
      //wider than a cell before it blends down: a one-cell lip leaks on the diagonals.
      var crestP = 1.5 * spacing;
      var bankP = Math.max(2 * spacing, P.carveBankK * widthOf[r0]) + crestP;
      var outerP = poolM + bankP, rP = Math.ceil(outerP / spacing);
      var capP = (g[s0] - (lvlP - depP)) + edgeMarginN;
      var px = s0 % w, py = (s0 - px) / w;
      //Only where a pool can be HELD. On a slope the berm's downhill side would have to stand
      //more than carveMaxBankFillM over the ground; capped, it leaks, and the water fans down
      //the hillside beside its own channel (island-sholes' long island). There the channel,
      //starting right at the source, is the better answer. The outlet is exempt: it is
      //supposed to be low, and the channel cuts through the berm there anyway.
      var pathC = [], pc = r0;
      for(var ps = 0; ps < 2 * rP && pc >= 0 && isR[pc]; ps++){ pathC.push(pc); pc = down[pc]; }
      var outletR2 = Math.pow(widthOf[r0] * 0.5 / spacing + 1, 2), ringLo = Infinity;
      for(var ry = py - rP; ry <= py + rP; ry++){
        if(ry < 0 || ry >= h) continue;
        for(var rx = px - rP; rx <= px + rP; rx++){
          if(rx < 0 || rx >= w) continue;
          var rr = Math.sqrt((rx - px) * (rx - px) + (ry - py) * (ry - py)) * spacing;
          if(rr < poolM || rr > poolM + crestP) continue;
          var nearOut = false;
          for(var q = 0; q < pathC.length && !nearOut; q++){
            var qx = pathC[q] % w, qy = (pathC[q] - qx) / w;
            if((rx - qx) * (rx - qx) + (ry - qy) * (ry - qy) <= outletR2) nearOut = true;
          }
          if(!nearOut && g[ry * w + rx] < ringLo) ringLo = g[ry * w + rx];
        }
      }
      if(ringLo !== Infinity && (lvlP + fbN - ringLo) * vScale > P.carveMaxBankFillM){ stats.poolsSkipped = (stats.poolsSkipped || 0) + 1; continue; }
      for(var yy = py - rP; yy <= py + rP; yy++){
        if(yy < 0 || yy >= h) continue;
        for(var xx = px - rP; xx <= px + rP; xx++){
          if(xx < 0 || xx >= w) continue;
          var rPM = Math.sqrt((xx - px) * (xx - px) + (yy - py) * (yy - py)) * spacing;
          if(rPM > outerP) continue;
          j = yy * w + xx;
          if(body[j] >= 0) continue;
          if(rPM <= poolM){
            if(capP > cutCap[j]) cutCap[j] = capP;
            var uP = (rPM / poolM - bedFlatK) / (1 - bedFlatK);
            uP = uP < 0 ? 0 : uP;
            var bP = lvlP - depP * (1 - uP * uP * (3 - 2 * uP));
            if(bP < bed[j]) bed[j] = bP;
          } else {
            var tP = Math.max(0, rPM - poolM - crestP) / (bankP - crestP);
            tP = tP * tP * (3 - 2 * tP);
            var lipP = (lvlP + fbN) * (1 - tP) + g[j] * tP;
            if(lipP > bank[j]) bank[j] = lipP;
          }
        }
      }
      stats.pools++;
    }

    var maxFillN = P.carveMaxFillM / vScale;
    var maxBankFillN = P.carveMaxBankFillM / vScale;
    //A spill fork's path and the cells beside it are never filled, and keep their plain bed: a fall
    //site's shoulders beside it buried its mouth under 3 m (sunken-shores 524,345, Dante: "we'd need
    //for the water from the waterfall not to block the other channel").
    //(its whole carved width: the disc the bed is stamped with, a cell more)
    var forkR = function(c){
      var q = Q[c[1] * w + c[0]];
      return Math.ceil(0.5 * _riverWidthM(q, P, spacing) / spacing) + 1;
    };
    var forkKeep = null;
    if(forks.length){
      forkKeep = new Uint8Array(n);
      for(k = 0; k < forks.length; k++){
        var fch = forks[k].chain;
        for(var fq = forks[k].start || 0; fq < fch.length; fq++){
          var rK = forkR(fch[fq]);
          for(var fy = fch[fq][1] - rK; fy <= fch[fq][1] + rK; fy++){
            for(var fx = fch[fq][0] - rK; fx <= fch[fq][0] + rK; fx++){
              if(fx >= 0 && fy >= 0 && fx < w && fy < h) forkKeep[fy * w + fx] = 1;
            }
          }
        }
      }
    }
    for(j = 0; j < n; j++){
      if(bed[j] !== Infinity) channelMask[j] = 1;
      var target;
      if(forkKeep && forkKeep[j]){
        target = bed[j] !== Infinity ? Math.min(Math.max(bed[j], g[j] - cutCap[j]), g[j]) : g[j];
        if(FS && FS.bed[j] !== Infinity) target = Math.min(target, FS.bed[j]);
      } else if(FS && FS.bed[j] !== Infinity){
        //a site's bed: its own cut cap (the gorge), and it may rebuild a notched lip up to the
        //bank cap (the lip is level across, rock gap or not)
        channelMask[j] = 1;
        target = Math.min(FS.bed[j], g[j] + maxBankFillN);
      } else if(FS && FS.sea[j] !== 0){
        target = g[j] + FS.sea[j];                          //scour pool + its sand rim, under the sea
      } else if(FS && FS.bank[j] !== -Infinity){
        //the shaped band both cuts (the face runs on straight past the water) and fills, fading out
        target = Math.max(g[j] - P.carveFallMaxCutM / vScale, Math.min(FS.bank[j], g[j] + maxBankFillN));
      } else if(bed[j] !== Infinity){
        target = Math.min(Math.max(bed[j], g[j] - cutCap[j]), g[j] + maxFillN);
      } else if(bank[j] !== -Infinity){
        target = Math.max(g[j], Math.min(bank[j], g[j] + maxBankFillN));
      } else continue;
      delta[j] = target - g[j];
    }
    //...and its path, up to its notch, stands spillForkSillM above the main outlet's sill: the
    //lowest pass from the pond out its main way over the carved ground (through the pond's own
    //uncut cells, which the carve leaves alone). Cut from the pond's level at its own depth, a
    //fork's flat path came out lower than that, and the re-solve poured the whole pond down it.
    for(k = 0; k < forks.length; k++){
      var fm = forks[k].main, fsd = forks[k].seed;
      if(!fm || !fm.length || !fsd) continue;
      var m0 = fm[0][1] * w + fm[0][0], s0c = fsd[1] * w + fsd[0];
      var mainSill = _minimaxPass(g, delta, s0c, m0, forkKeep, w, h, 40000);
      if(!(mainSill > -Infinity)) continue;
      var floorN = mainSill + P.spillForkSillM / vScale;
      var fpc = forks[k].chain;
      for(var fq2 = forks[k].start || 0; fq2 < fpc.length; fq2++){
        var rF = forkR(fpc[fq2]);
        for(var my = fpc[fq2][1] - rF; my <= fpc[fq2][1] + rF; my++){
          for(var mx = fpc[fq2][0] - rF; mx <= fpc[fq2][0] + rF; mx++){
            if(mx < 0 || my < 0 || mx >= w || my >= h) continue;
            var jm = my * w + mx;
            if(g[jm] + delta[jm] < floorN) delta[jm] = Math.min(floorN, g[jm]) - g[jm];
          }
        }
      }
    }
    //1f. NO DAM BEHIND A CREEK. The carve leaves standing water alone, so a creek cut a metre down at
    //the edge of the pond it leaves kept a strip of the pond's uncut floor between the two. The
    //re-solve stood the pond behind that strip and started the creek on top of it: two pieces of
    //water with dry ground between (the spring on checkerboard-islands' west island, 2026-12-17).
    //The creek's bed now runs on up the flow path into the pond until the floor is that low. Ponds
    //the solve found itself only: an authored lake keeps its rim (below).
    if(P.carvePondLeadM > 0 && S.bodies) stats.pondLeadCells = _cutPondExits(g, delta, S, isR, down, Q, widthOf, FS, w, h, spacing, vScale, P);
    //AN AUTHORED LAKE KEEPS ITS RIM. A creek leaving a lake is trenched from the lake's edge on,
    //so the carve lowered the very crest the lake pours over: on checkerboard-islands (2026-12-16)
    //the 7 m crater's crest went 6.00 -> 5.24 m and its outlet 1.7 -> 2.9 m³/s; unscaled, the
    //trench reached below the crater floor and the re-solve drained the lake to one cell. Within
    //carveLakeRimM of an authored lake's water, the carve never cuts below that lake's crest (the
    //lowest ground round its edge). The channel starts past the rim instead.
    stats.lakeRimCells = P.carveLakeRimM > 0 ? _keepLakeRims(g, delta, S, w, h, Math.max(1, Math.round(P.carveLakeRimM / spacing))) : 0;
    for(j = 0; j < n; j++){
      var dM2 = delta[j] * vScale;
      if(dM2 < 0){ stats.carvedCells++; if(-dM2 > stats.maxCutM) stats.maxCutM = -dM2; }
      else if(dM2 > 0){ stats.raisedCells++; if(dM2 > stats.maxFillM) stats.maxFillM = dM2; }
    }
    return { delta: delta, stats: stats, channelMask: channelMask, fallSites: FS ? FS.sites : [], spillForks: S.spillForks || [] };
  }
  //carveChannels 1f: cut each creek's bed back into the auto pond it leaves. Works on `delta`, after
  //every stamp, so it starts from the bed the creek really got (a fall site's approach included).
  //Returns the cells lowered.
  function _cutPondExits(g, delta, S, isR, down, Q, widthOf, FS, w, h, spacing, vScale, P){
    var n = w * h, body = S.body, bodies = S.bodies, cut = 0, i, k;
    var slopeN = P.carveMinSlope / vScale, maxCutN = (P.carveMaxCutM + P.carveIncisionMaxM) / vScale;
    var isAuto = function(c){ return body[c] >= 0 && bodies[body[c]] && bodies[body[c]].auto; };
    //The pond cells that pour into a river cell, and each pond cell's strongest inflow.
    var exits = [], inn = new Int32Array(n).fill(-1);
    for(i = 0; i < n; i++){
      var d = down[i];
      if(d < 0 || !isAuto(i) || Q[i] < P.minRiverDischarge) continue;
      if(body[d] === body[i]){ if(inn[d] < 0 || Q[i] > Q[inn[d]]) inn[d] = i; }
      else if(isR[d]) exits.push(i);
    }
    for(var e = 0; e < exits.length; e++){
      var o = down[exits[e]], bedN = g[o] + delta[o], c = exits[e], len = _stepLen(c, o, w, spacing), path = [], ok = true;
      while(c >= 0 && g[c] + delta[c] > bedN + slopeN * len){
        if(len > P.carvePondLeadM || g[c] - bedN > maxCutN){ ok = false; break; }
        path.push([c, bedN + slopeN * len]);
        var u = inn[c];
        if(u >= 0) len += _stepLen(u, c, w, spacing);
        c = u;
      }
      if(!ok || !path.length) continue;
      //As wide as the creek it feeds (a site's approach starts as a funnel: its narrow end).
      var half = 0.5 * widthOf[o] * (FS && FS.own[o] ? P.carveApproachTaperK : 1);
      half = Math.max(half, 0.5 * P.minRiverWidthM, spacing);
      var bankM = Math.max(2 * spacing, 0.5 * half), rC = Math.ceil((half + bankM) / spacing), id = body[exits[e]];
      for(k = 0; k < path.length; k++){
        var cx = path[k][0] % w, cy = (path[k][0] - cx) / w;
        for(var y = Math.max(0, cy - rC); y <= Math.min(h - 1, cy + rC); y++){
          for(var x = Math.max(0, cx - rC); x <= Math.min(w - 1, cx + rC); x++){
            var r = Math.sqrt((x - cx) * (x - cx) + (y - cy) * (y - cy)) * spacing, j = y * w + x;
            if(r > half + bankM || (body[j] !== id && body[j] >= 0)) continue;
            var t = r <= half ? 0 : (r - half) / bankM, at = g[j] + delta[j];
            if(!(at > path[k][1])) continue;
            t = t * t * (3 - 2 * t);
            var to = path[k][1] * (1 - t) + at * t;
            if(to < at){ delta[j] = to - g[j]; cut++; }
          }
        }
      }
    }
    return cut;
  }

  //carveChannels' rim guard (see its call). `S` is the run() result the carve was made from: its
  //body field and bodies say which cells are an authored lake's (kind 'lake', not auto). Returns
  //how many cells it held up.
  function _keepLakeRims(g, delta, S, w, h, rC){
    var bodies = S.bodies || [], body = S.body, n = w * h, held = 0;
    if(!body) return 0;
    for(var b = 0; b < bodies.length; b++){
      if(bodies[b].kind !== 'lake' || bodies[b].auto) continue;
      //Its cells, and its crest: the lowest ground 8-adjacent to them.
      var dist = new Int16Array(n).fill(-1), q = [], crest = Infinity, i, k;
      for(i = 0; i < n; i++) if(body[i] === b){ dist[i] = 0; q.push(i); }
      if(!q.length) continue;
      for(var qi = 0; qi < q.length; qi++){
        var c = q[qi], cx = c % w, cy = (c - cx) / w, dc = dist[c];
        if(dc >= rC) continue;
        for(k = 0; k < 8; k++){
          var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
          if(nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          var j = ny * w + nx;
          if(dist[j] >= 0) continue;
          dist[j] = dc + 1; q.push(j);
          if(dc === 0 && g[j] < crest) crest = g[j];
        }
      }
      if(!(crest < Infinity)) continue;
      for(qi = 0; qi < q.length; qi++){
        var r = q[qi];
        if(dist[r] <= 0) continue;
        var floor = g[r] < crest ? g[r] : crest;
        if(g[r] + delta[r] < floor){ delta[r] = floor - g[r]; held++; }
      }
    }
    return held;
  }

  //_carveFallSites(C) — stage 1c of carveChannels: THE RIVER OWNS ITS FALLS (Dante, 2026-09-23).
  //Every hiccup of a-water's waterfall skirt came from the ground at a fall, not from the fall: a
  //sill behind the lip, a rock notch in it, a dry rib down the face, jagged treads, a one-texel
  //bilinear ramp at every brink. Each fix there covered one configuration and the next world
  //brought new ones. So a fall is carved into ONE shape, and exported, and the renderer meets that:
  //  - an APPROACH: a tread at the lip's level, flat across the whole wet width, carveFallApproachM
  //    long (the sheet's lead-in), falling only carveMinSlope;
  //  - a LIP: one straight edge, square to the reach (the chord through the fall, not D8's
  //    axis/diagonal), level across, so every strand leaves together;
  //  - a vertical FACE (one texel on the heightfield, but a known, clean one);
  //  - STEPS of at most carveFallMaxStepM: a taller drop is split evenly, and each tread is at
  //    long enough to hold the jet's landing, its whole pool, and then the next approach (a pool
  //    reaching the next lip sank that lip's approach by up to a metre). On a chute the most
  //    steps that fit the chute's own length win (least cut). A sheer face taller than a step
  //    has no room, so its upper lips move BACK into the approach: a short gorge, capped at
  //    carveFallMaxCutM, past which the site is left to the plain carve;
  //  - a PLUNGE POOL at each landing, carveFallPoolK x the drop deep, whose surface is the next
  //    tread's. Landing in a lake: the lake is the pool. Landing in the sea: a scour pool in the
  //    seabed with the scoured sand piled in a low ring round it;
  //  - BANKS that blend to the ground over carveFallBlendM; nothing outside the corridor moves.
  //Levels are the carve's BED levels (normalized); lengths are metres; positions are grid cells.
  //Returns { bed, bank, sea, own, sites, skipped }: bed/bank override the discs inside a site,
  //`sea` is a delta on ocean cells, `own` marks the river centres whose discs the site replaces.
  function _carveFallSites(C){
    var w = C.w, h = C.h, n = w * h, g = C.g, sp = C.spacing, vS = C.vScale, P = C.P;
    var isR = C.isR, down = C.down, up = C.up, Q = C.Q, body = C.body, bodies = C.bodies;
    var bedC = C.bedC, widthOf = C.widthOf, steep = C.steep, order = C.order;
    var GR = 9.81, i, k, x, y, j;
    var out = { bed: new Float32Array(n).fill(Infinity), bank: new Float32Array(n).fill(-Infinity),
                sea: new Float32Array(n), own: new Uint8Array(n), sites: [], skipped: 0, skips: [] };
    var zone = new Uint8Array(n);
    //(a trickle is no fall: it keeps the plain carve, and no site digs into the face for it)
    for(i = 0; i < n; i++) if(isR[i] && Q[i] >= P.waterfallMinDischargeM3s && (C.isFall[i] || (steep && steep[i]))) zone[i] = 1;
    var seen = new Uint8Array(n);
    var slopeN = P.carveMinSlope / vS, fbN = P.carveFreeboardM / vS;
    var bodyKind = function(c){ return (c >= 0 && body[c] >= 0 && bodies[body[c]]) ? bodies[body[c]] : null; };
    var cellOf = function(fx, fy){
      var cx = Math.round(fx), cy = Math.round(fy);
      return (cx < 0 || cy < 0 || cx >= w || cy >= h) ? -1 : cy * w + cx;
    };
    var cascade = 0;
    var bedJ = [], bedV = [], bankJ = [], bankV = [], seaJ = [], seaV = [];
    //CASCADES. A site whose lip is a short walk below another's foot is the next step of the same
    //staircase: its approach reaches back to meet that site's pool, at that site's lower tread.
    //Stamped apart, the strip between them kept the old ground (falls-lab B: a 1.5 m rim of the
    //original bowl stood 0.3-0.9 m over both treads, a sill in front of the next lip).
    var linkOf = new Int32Array(n).fill(-1), recs = [], byCascade = [];
    var linkGapM = 12;

    runs: for(var o = 0; o < n; o++){
      var z0 = order[o];
      if(!zone[z0] || seen[z0]) continue;
      //--- the run: zone cells down the flow (one non-zone cell bridged, as run() does) ---
      var cells = [z0]; seen[z0] = 1;
      var cur = down[z0];
      while(cur >= 0 && isR[cur] && !seen[cur]){
        if(zone[cur]){ cells.push(cur); seen[cur] = 1; cur = down[cur]; continue; }
        var nx = down[cur];
        if(nx >= 0 && isR[nx] && zone[nx] && !seen[nx]){ cells.push(cur); seen[cur] = 1; cur = nx; continue; }
        break;
      }
      var foot = cur;
      if(foot < 0) continue;
      //BASIC SITE. A run the full site cannot take (its creek starts on the face, the step above's
      //pool sits behind its lip, or the gorge would cut too deep) is tried once more as the
      //simplest site that still makes a fall: one plunge at the brink where it is, lips never moved
      //back, whatever approach fits (none at all is allowed), and a cut cap that grows with the
      //drop. Without it the fall is drawn over the raw slope (island-sholes-redux, 2026-10-16:
      //7 of the mountain's 10 falls had no site).
      var basic = false;
      attempt: for(;;){
        var landBody = bodyKind(foot);
        var topN = bedC[z0];
        var rec = linkOf[z0] >= 0 ? recs[linkOf[z0]] : null;
        //the site this run's creek comes down from, linked as its next step or not (see sStart)
        var recAbove = rec;
        if(rec && (topN - rec.belowN) * vS > 1.0) rec = null;
        //...and meets it at its tread, unless the step above lands in a lake: the ground between is
        //then that lake's rim, and cutting the approach through it would drain it (the gorge rule)
        var meet = !!(rec && rec.dug);
        if(meet) topN = Math.min(topN, rec.belowN);
        var footN = landBody ? landBody.level : (isR[foot] ? bedC[foot] : g[foot]);
        var D = (topN - footN) * vS;
        //Every run that leaves without a site says why (out.skips): a fall without one is drawn
        //over the raw slope, so "why is this one bare" has to be answerable from the solve.
        var skip = function(why, extra){
          var r = { x: z0 % w, y: (z0 - z0 % w) / w, why: why, dropM: +((topN - footN) * vS).toFixed(1) };
          if(extra) for(var ek in extra) r[ek] = extra[ek];
          out.skips.push(r);
        };
        if(!(D >= P.waterfallMinDropM)){ skip('drop'); continue runs; }
        var W = 0, Qz = 0;
        for(k = 0; k < cells.length; k++){ if(widthOf[cells[k]] > W) W = widthOf[cells[k]]; if(Q[cells[k]] > Qz) Qz = Q[cells[k]]; }
        if(!(W > 0) || !(Qz > 0)) continue runs;

        //--- the axis: the chord through the fall, max(4 m, W) either side of it ---
        var Lf = Math.max(4, W), ox = z0 % w, oy = (z0 - ox) / w;
        var a = z0, acc = 0, upPath = [];
        while(acc < 80 && up[a] >= 0){ var ua = up[a]; acc += _stepLen(ua, a, w, sp); a = ua; upPath.push(a); }
        var ia = z0; acc = 0;
        for(k = 0; k < upPath.length && acc < Lf; k++){ acc += _stepLen(upPath[k], ia, w, sp); ia = upPath[k]; }
        var ib = foot; acc = 0;
        while(acc < Lf && down[ib] >= 0){ var db = down[ib]; acc += _stepLen(ib, db, w, sp); ib = db; }
        var fx = (ib % w) - (ia % w), fy = ((ib - ib % w) / w) - ((ia - ia % w) / w);
        var fl = Math.sqrt(fx * fx + fy * fy);
        if(!(fl > 0)) continue runs;
        fx /= fl; fy /= fl;
        //Near a grid axis or diagonal, ON it: a lip a degree or two off an axis is a row of cells
        //with a one-cell jog (a 0.5 m step in falls-lab C's takeoff line), and the chord is only good
        //to a few degrees anyway where D8 wanders over a pool (4.4° on falls-lab B's last step).
        var snapR = P.carveFallAxisSnapDeg * DEG2RAD;
        if(snapR > 0){
          var ang = Math.atan2(fy, fx), q8 = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
          if(Math.abs(ang - q8) <= snapR){ fx = Math.cos(q8); fy = Math.sin(q8); if(Math.abs(fx) < 1e-12) fx = 0; if(Math.abs(fy) < 1e-12) fy = 0; }
        }
        var sOf = function(c){ var cx = c % w, cy = (c - cx) / w; return ((cx - ox) * fx + (cy - oy) * fy) * sp; };
        //the centreline profile the lips are placed on: upstream, the run, the foot
        var prof = upPath.concat(cells, [foot]);
        var sFoot = sOf(foot);

        //--- the staircase ---
        var qW = Qz / W, yc = Math.cbrt(qW * qW / GR), vc = Math.sqrt(GR * yc);   //the brink is critical
        var dT = Math.pow(Qz * P.manningN / (W * Math.sqrt(Math.max(P.carveMinSlope, P.minChannelSlope))), 0.6);
        if(dT < 0.05) dT = 0.05;
        var LaT = Math.max(P.carveFallApproachM, 2 * sp);       //a tread's lead-in between steps
        var plan = function(m){
          var hs = D / m, xl = vc * Math.sqrt(2 * hs / GR), pr = Math.max(0.5 * W, 0.5 * hs, 2);
          return { m: m, h: hs, xL: xl, poolR: pr, Lt: xl + pr + LaT };
        };
        var Lz = Math.max(sp, sFoot);
        //No limit on a step by default (Dante, after the gorge staircase: "we likely don't want a
        //limit on how far these waterfalls can fall"): a sheer face is one plunge. A chute still
        //becomes the most steps whose treads fit its own length.
        var nMin = P.carveFallMaxStepM > 0 ? Math.max(1, Math.ceil(D / P.carveFallMaxStepM - 1e-6)) : 1;
        var nMax = Math.max(nMin, Math.floor(D / Math.max(P.carveStepHeightM, P.waterfallMinDropM) + 1e-6));
        var pl = plan(nMin);
        for(var m = nMax; m > nMin; m--){ var pm = plan(m); if((m - 1) * pm.Lt <= Lz){ pl = pm; break; } }
        if(basic === 'behind') pl = plan(nMin);       //a spring on the face pours off it in one plunge
        var nS = pl.m, hN = pl.h / vS, dTN = dT / vS;
        var A = [], p = [];                             //A[k] = bed above lip k (1-based); A[nS+1] = the foot
        //Lips from the bottom up: each as far downstream as the ground still stands at its tread
        //(the tread is CUT into the ground, never built), and a tread's length upstream of the next.
        //...and no further than the first cell ACROSS the lip (wet width + shoulders) that the face
        //has already cut below the tread by more than a bank fill: off the grid's axes the face reaches in between the path's
        //cells, and those cells, filled back up to the lip (capped), left the lip row 4 m ragged.
        var halfC = 0.5 * sp * (Math.abs(fx) + Math.abs(fy)), acrossM = 0.5 * W + Math.max(P.carveFallShoulderM, P.carveFallShoulderK * W);
        var extC = Math.ceil((Math.max(sFoot, 0) + 4 + acrossM) / sp) + 1;
        var lastS = function(level){
          var best = -Infinity;
          for(var q = 0; q < prof.length; q++){
            var c = prof[q], s = sOf(c);
            if(s <= sFoot - 0.5 * sp && g[c] >= level - 0.5 / vS && s + 0.5 * sp > best) best = s + 0.5 * sp;
          }
          if(best === -Infinity) best = 0.5 * sp;
          for(var yy = Math.max(0, oy - extC); yy <= Math.min(h - 1, oy + extC); yy++){
            for(var xx = Math.max(0, ox - extC); xx <= Math.min(w - 1, ox + extC); xx++){
              var sx = ((xx - ox) * fx + (yy - oy) * fy) * sp;
              if(sx > best + halfC || sx < best - 4) continue;
              if(Math.abs((-(xx - ox) * fy + (yy - oy) * fx) * sp) > acrossM) continue;
              var jj = yy * w + xx;
              //deeper than a fill can repair (a notch in the lip is filled level, not retreated from)
              if(body[jj] < 0 && g[jj] < level - P.carveMaxBankFillM / vS && sx - halfC < best) best = sx - halfC;
            }
          }
          return best;
        };
        //Twice: a gorge moves the first lip upstream, where the creek's own bed stands higher than
        //at the old brink (0.26 m on falls-lab A, a riffle down onto the approach). The top level is
        //re-read there and the steps re-spread over the drop from it.
        for(var pass = 0; pass < (basic ? 1 : 2); pass++){
          for(k = 1; k <= nS; k++) A[k] = topN - (k - 1) * hN;
          A[nS + 1] = footN;
          p[nS] = Math.min(lastS(A[nS]), sFoot - 0.5 * sp);
          for(k = nS - 1; k >= 1; k--) p[k] = Math.min(lastS(A[k]), p[k + 1] - pl.Lt);
          if(pass || p[1] >= -0.5 * sp) break;
          var topAt = topN, bestD = Infinity;
          for(k = 0; k < upPath.length; k++){
            var dd = Math.abs(sOf(upPath[k]) - (p[1] - 0.5 * sp));
            if(dd < bestD){ bestD = dd; topAt = bedC[upPath[k]]; }
          }
          if(!(topAt > topN)) break;
          topN = topAt; D = (topN - footN) * vS; hN = (topN - footN) / nS; pl.h = hN * vS;
        }
        //A creek that BEGINS on the face keeps its lips at or below the run's top: retreating along
        //the side-slope moved a spring's lip 11 m up the hill behind it and dug the spring into a
        //16 m pit.
        if(basic === 'behind'){
          for(k = 1; k <= nS; k++){
            var pMin = (k === 1 ? -0.5 * sp : p[k - 1] + pl.Lt);
            if(p[k] < pMin) p[k] = Math.min(pMin, sFoot - 0.5 * sp);
          }
        }
        //Lips move back (and the approach lies) only over creek whose ground holds the top tread: a
        //plateau. Behind a lake, a pit or a rise's back slope, a gorge would drain what stands
        //behind it (a creek spilling over a ridge, check-carve 5). Where the creek itself begins at
        //a lake or a source, that is the approach.
        var sHold = 0, holdEnd = true;
        for(k = 0; k < upPath.length; k++){
          if(g[upPath[k]] >= A[1] - 0.5 / vS) sHold = sOf(upPath[k]);
          else { holdEnd = false; break; }
        }
        //The first approach is LONG (grabby, Dante 2026-09-23): a wet width of level lead-in, so the
        //creek arrives at the lip straight and settled. It shortens to what the plateau holds; only
        //less than a tread's lead-in skips the site.
        var La = meet ? LaT : Math.max(LaT, P.carveFallApproachK * W);   //a linked step meets the pool above
        if(!holdEnd){
          var avail = p[1] - (sHold - 0.5 * sp);
          if(avail < (basic ? 0 : LaT)){
            if(!basic && P.carveFallBasic){ basic = 'plateau'; continue attempt; }
            out.skipped++; skip('plateau', { availM: +avail.toFixed(1), needM: +LaT.toFixed(1) }); continue runs;
          }
          if(La > avail) La = avail;
        } else if(p[1] < sHold - 0.5 * sp){
          if(!basic && P.carveFallBasic){ basic = 'behind'; continue attempt; }
          if(!basic){ out.skipped++; skip('behind'); continue runs; }
          La = 0;                                     //the creek begins on the face: no approach
        }
        //...and no longer than the creek above lets it stay shallow: the tread is cut LEVEL, so laid
        //back through a steep chute its upstream end stood metres below the creek, a HEADWALL the
        //re-solve on the carved ground found as a new fall with no site (sunken-shores fall 7: 3 m
        //at the top of a 6.6 m approach, 2026-10-25). It stops where the cut would pass
        //carveApproachMaxCutM, but never shorter than a tread's lead-in.
        if(!meet && La > LaT){
          var ground = function(sAt){
            var bb = null, bd = Infinity;
            for(var q = 0; q < upPath.length; q++){ var dq = Math.abs(sOf(upPath[q]) - sAt); if(dq < bd && isR[upPath[q]]){ bd = dq; bb = bedC[upPath[q]]; } }
            if(bb != null && bd <= 2 * sp) return bb;
            var ca = cellOf(ox + fx * sAt / sp, oy + fy * sAt / sp);
            return ca >= 0 ? g[ca] : null;
          };
          for(var dA = LaT; dA <= La + 1e-6; dA += sp){
            var gA = ground(p[1] - dA);
            if(gA != null && (gA - A[1]) * vS > P.carveApproachMaxCutM){ La = Math.max(LaT, dA - sp); break; }
          }
        }
        var sStart = p[1] - La, sEnd = p[nS] + pl.xL + pl.poolR;
        //NEVER BACK INTO A SITE ALREADY PLACED (2026-11-10). A fall a short way below another is
        //its next step only when its creek starts within a metre of that site's foot (`rec`); a
        //little more of a sill between them and it is carved on its own, with a first approach a
        //wet width long and a blend ramp above that. Both were measured on the ground as it stood
        //before the site above was carved, and both are cut level at THIS site's tread, so they ran
        //back through the pool, the face and the lip above: a trench a whole drop deep behind that
        //lip, its water standing metres deep in it and its curtain hung off a brink that was no
        //longer there (two 7 m ledges 14 m apart, 30 m3/s). The approach and its ramp now stop at
        //the end of the site this creek comes down from.
        var rampRoom = Infinity;
        if(!meet && recAbove){
          //(only the site this creek FLOWS from, found down the flow from its foot: a site on another
          //creek that merely lies beside this approach is not in its way)
          var sWall = ((recAbove.ex - ox) * fx + (recAbove.ey - oy) * fy) * sp;
          if(sWall < p[1]){
            if(sStart < sWall) sStart = sWall;
            rampRoom = Math.max(0, sStart - sWall);
          }
        }
        if(meet){
          var sPrev = ((rec.ex - ox) * fx + (rec.ey - oy) * fy) * sp;
          if(sPrev > sStart - linkGapM) sStart = Math.min(sStart, sPrev);
        }
        //the approach falls carveMinSlope to the lip; a linked one runs from the tread above
        var appRise = slopeN;
        if(meet && p[1] - sStart > 1e-6) appRise = Math.max(slopeN, (rec.belowN - A[1]) / (p[1] - sStart));
        var hw = 0.5 * W, poolDN = P.carveFallPoolK * pl.h / vS;
        var shoulder = Math.max(P.carveFallShoulderM, P.carveFallShoulderK * W);
        var blend = Math.max(P.carveFallBlendM, P.carveFallBlendK * W);
        var kinds = [], lands = [], touch = [];
        for(k = 1; k <= nS; k++){
          var lc = cellOf(ox + fx * (p[k] + pl.xL) / sp, oy + fy * (p[k] + pl.xL) / sp);
          var lb = bodyKind(lc);
          touch[k] = (lb && lb.kind !== 'ocean') ? lb : null;   //a dug pool that runs into a lake stands at its level
          //A lake is the pool only where it takes the WHOLE landing line: falls-lab C's bowl is
          //narrower at the cliff foot than its 21 m curtain, and the edges landed on the bank
          //(splash and foam lopsided onto the land, Dante 2026-09-23). Then the site digs its pool,
          //which runs into the lake.
          if(!(lb && lb.kind === 'ocean')){
            for(var q5 = -2; q5 <= 2; q5++){
              var tq = 0.5 * q5 * hw, lq = cellOf(ox + (fx * (p[k] + pl.xL) - fy * tq) / sp, oy + (fy * (p[k] + pl.xL) + fx * tq) / sp);
              var bq = bodyKind(lq);
              if(bq && bq.kind !== 'ocean' && !touch[k]) touch[k] = bq;
              if(bq !== lb) lb = null;
            }
          }
          kinds[k] = lb ? (lb.kind === 'ocean' ? 'sea' : 'lake') : 'dug';
          lands[k] = lb;
        }
        //The ends ramp into the creek the site interrupts: over `blend` above the approach (unless it
        //meets the pool of the step above), and past the last pool (a dug one) back to the creek's bed.
        var natBed = function(path, sAt){
          var best = -1, bd = Infinity;
          for(var q = 0; q < path.length; q++){ var dq = Math.abs(sOf(path[q]) - sAt); if(dq < bd && isR[path[q]]){ bd = dq; best = path[q]; } }
          return best >= 0 ? bedC[best] : null;
        };
        var downPath = [], dc = foot, dAcc = 0;
        while(dc >= 0 && dAcc < sEnd - sFoot + blend + 2 * sp){ downPath.push(dc); var dn2 = down[dc]; if(dn2 < 0) break; dAcc += _stepLen(dc, dn2, w, sp); dc = dn2; }
        var rampUp = meet ? 0 : Math.min(blend, rampRoom), rampDn = kinds[nS] === 'dug' ? blend : 0;
        //Upstream, the creek's bed where it has one; else the ground on the axis. A creek that
        //arrives through a pond (an auto-lake: no river cells above the run) had no bed to ramp to,
        //so the approach ended in a sheer headwall where it cut through the pond's outlet: the
        //re-solve's water fell off it as a fall with no site (sunken-shores fall 7, 2026-10-25).
        var bedAbove = function(sAt){
          var b0 = natBed(upPath, sAt);
          if(b0 != null) return b0;
          var ca = cellOf(ox + fx * sAt / sp, oy + fy * sAt / sp);
          return ca >= 0 ? g[ca] : null;
        };
        var bedUp = rampUp ? bedAbove(sStart - rampUp) : null;
        var bedDn = rampDn ? natBed(downPath, sEnd + rampDn) : null;
        if(bedUp == null) rampUp = 0;
        if(bedDn == null) rampDn = 0;
        //The floor of the site along the reach (the tread bed; the foot's level past the last lip).
        var floorAt = function(sC){
          if(sC < sStart){
            var u0 = (sStart - sC) / rampUp, a0 = A[1] + appRise * (p[1] - sStart);
            return a0 + (bedUp - a0) * u0 * u0 * (3 - 2 * u0);
          }
          var k2 = 0;
          while(k2 < nS && sC > p[k2 + 1]) k2++;
          if(k2 < nS) return A[k2 + 1] + (k2 === 0 ? appRise : slopeN) * (p[k2 + 1] - sC);
          if(sC > sEnd){ var u1 = (sC - sEnd) / rampDn; return A[nS + 1] + (bedDn - A[nS + 1]) * u1 * u1 * (3 - 2 * u1); }
          return A[nS + 1];
        };

        //--- stamp (into scratch lists first: the whole site goes in, or none of it) ---
        //Across the reach, from the middle out: the WATER (the wet width, a flat bed level across);
        //the SHOULDERS, a dry shelf of rock a freeboard over the water each side, so the water never
        //meets a wall at the lip or in the pool; then a SHAPED band that carries the site's levels
        //out (so the face runs on straight past the water, a cliff square to the reach) and fades
        //them back into the ground. The pool basin is a disc and may reach past the water.
        bedJ.length = bedV.length = bankJ.length = bankV.length = seaJ.length = seaV.length = 0;
        var maxCut = 0;
        var s0 = sStart - rampUp, s1 = sEnd + rampDn;
        var poolStraight = Math.max(0, hw - 1);
        var outer = hw + shoulder + blend;
        //THE FUNNEL. A cascade's first approach was a level rectangle the lip's full wet width
        //(widthK·√Q) and as long, laid on a creek that runs 1-2 m wide down its slope: from above,
        //the creek ballooned into a box of still water just above the lip (sunken-shores fall 9,
        //Dante 2026-10-25). Its water now narrows upstream to carveApproachTaperK of the wet width,
        //full only over the last carveApproachFullM before the lip, the shoulders and band following;
        //and the band fades into the ground at the back, so the corners round off.
        var hwUpT = Math.min(hw, Math.max(sp, P.carveApproachTaperK * hw));
        var sFull = p[1] - Math.max(P.carveApproachFullM, sp), taper = !meet && hwUpT < hw && sFull > s0;
        var hwAt = function(sC){
          if(!taper || sC >= sFull) return hw;
          var u = Math.max(0, (sC - s0) / (sFull - s0));
          return hwUpT + (hw - hwUpT) * u * u * (3 - 2 * u);
        };
        var ext = Math.ceil((Math.max(Math.abs(s0), Math.abs(s1)) + outer) / sp) + 1;
        for(y = Math.max(0, oy - ext); y <= Math.min(h - 1, oy + ext); y++){
          for(x = Math.max(0, ox - ext); x <= Math.min(w - 1, ox + ext); x++){
            var sC = ((x - ox) * fx + (y - oy) * fy) * sp, tC = (-(x - ox) * fy + (y - oy) * fx) * sp;
            var at = Math.abs(tC);
            if(sC < s0 || sC > s1 || at > outer) continue;
            //(in the funnel, |t| is measured as if the water were the lip's width, so every band
            //below keeps its own width and only the water's edge moves in)
            var hwS = hwAt(sC);
            if(hwS < hw) at = at <= hwS ? at * hw / hwS : at + (hw - hwS);
            if(at > outer) continue;
            j = y * w + x;
            if(body[j] >= 0) continue;                  //standing water is never carved (the sea: below)
            var kk = 0;
            while(kk < nS && sC > p[kk + 1]) kk++;      //lips passed
            var tread = floorAt(sC);
            var pb = Infinity, inPool = false;
            if(kk > 0 && kinds[kk] !== 'lake'){
              //a STADIUM, not a disc: full depth across the whole wet width, rounding off only past
              //it. A disc left the sheet's outer edges landing on tread-level rock in front of the
              //face, which cut through the base of every sheet (falls-lab B and D, 2026-09-23).
              var tSt = Math.max(0, Math.abs(tC) - poolStraight);
              var rr = Math.sqrt((sC - p[kk] - pl.xL) * (sC - p[kk] - pl.xL) + tSt * tSt);
              //...and no wider than the water and half a shoulder: its round ends reached past the
              //shoulders into the shaped band and left a pit of water of its own there (D, 2026-09-23)
              if(Math.abs(tC) > hw + 0.5 * shoulder) rr = Infinity;
              if(rr < pl.poolR){
                var u = (rr / pl.poolR - 0.6) / 0.4; u = u < 0 ? 0 : u;
                pb = A[kk + 1] - poolDN * (1 - u * u * (3 - 2 * u)); inPool = true;
              }
            }
            var shelf = tread + dTN + fbN;
            if(at <= hw){
              bedJ.push(j); bedV.push(Math.min(tread, pb));
              //What the site digs out of the hill: the treads above the last lip (a gorge) and the
              //ground past it (a slope cut back to the foot), not the pools and not the face itself
              //stepping back a cell or two to where the whole width holds the lip.
              var cut = (g[j] - tread) * vS;
              if(sC >= sStart && (kk < nS || sC > p[nS] + Math.max(2 * sp, 1)) && cut > maxCut) maxCut = cut;
            } else if(at <= hw + shoulder || inPool){
              bedJ.push(j); bedV.push(Math.min(shelf, pb));
            } else {
              var tb = (at - Math.max(hw + shoulder, 0)) / blend; tb = Math.min(1, tb); tb = tb * tb * (3 - 2 * tb);
              if(taper && sC < s0 + blend){ var ub = (sC - s0) / blend; ub = 1 - ub * ub * (3 - 2 * ub); tb = Math.max(tb, ub); }
              bankJ.push(j); bankV.push(shelf * (1 - tb) + g[j] * tb);
            }
          }
        }
        //sea landings: a scour pool in the seabed, its sand in a ring round it (volume-balanced)
        for(k = 1; k <= nS; k++){
          if(kinds[k] !== 'sea') continue;
          var lxS = ox + fx * (p[k] + pl.xL) / sp, lyS = oy + fy * (p[k] + pl.xL) / sp;
          var rIn = pl.poolR, rOut = 1.6 * pl.poolR, rc = Math.ceil(rOut / sp) + 1;
          var capN = lands[k].level - 0.3 / vS, cutSum = 0, bumpSum = 0, ringJ = [], ringB = [];
          for(y = Math.max(0, Math.floor(lyS) - rc); y <= Math.min(h - 1, Math.ceil(lyS) + rc); y++){
            for(x = Math.max(0, Math.floor(lxS) - rc); x <= Math.min(w - 1, Math.ceil(lxS) + rc); x++){
              j = y * w + x;
              if(body[j] < 0 || bodies[body[j]] !== lands[k]) continue;
              var rS = Math.sqrt((x - lxS) * (x - lxS) + (y - lyS) * (y - lyS)) * sp;
              if(rS < rIn){
                var uS = (rS / rIn - 0.6) / 0.4; uS = uS < 0 ? 0 : uS;
                var dS = -poolDN * (1 - uS * uS * (3 - 2 * uS));
                seaJ.push(j); seaV.push(dS); cutSum -= dS;
              } else if(rS < rOut){
                var bump = Math.sin(Math.PI * (rS - rIn) / (rOut - rIn));
                ringJ.push(j); ringB.push(bump); bumpSum += bump;
              }
            }
          }
          if(bumpSum > 0){
            var rimN = P.carveFallScourRimK * cutSum / bumpSum;
            for(var q2 = 0; q2 < ringJ.length; q2++){
              var jr = ringJ[q2], add = Math.min(rimN * ringB[q2], capN - g[jr]);
              if(add > 0){ seaJ.push(jr); seaV.push(add); }
            }
          }
        }
        var cutCap = basic ? Math.max(P.carveFallMaxCutM, P.carveFallBasicCutK * D) : P.carveFallMaxCutM;
        if(maxCut > cutCap && !basic && P.carveFallBasic){ basic = 'cut'; continue attempt; }
        if(maxCut > cutCap || !bedJ.length){ out.skipped++; skip(bedJ.length ? 'cut' : 'empty', { cutM: +maxCut.toFixed(1), basic: basic }); continue runs; }

        //--- commit ---
        for(k = 0; k < bedJ.length; k++){ j = bedJ[k]; if(bedV[k] < out.bed[j]) out.bed[j] = bedV[k]; }
        for(k = 0; k < bankJ.length; k++){ j = bankJ[k]; if(out.bank[j] === -Infinity || Math.abs(bankV[k] - g[j]) > Math.abs(out.bank[j] - g[j])) out.bank[j] = bankV[k]; }
        for(k = 0; k < seaJ.length; k++) out.sea[seaJ[k]] += seaV[k];
        for(k = 0; k < bedJ.length; k++) if(isR[bedJ[k]]) out.own[bedJ[k]] = 1;
        var cid = rec ? rec.cascade : cascade++, stepBase = rec ? rec.nextStep : 0;
        if(!byCascade[cid]) byCascade[cid] = [];
        for(k = 1; k <= nS; k++){
          var lipX = ox + fx * p[k] / sp, lipY = oy + fy * p[k] / sp;
          var poolX = ox + fx * (p[k] + pl.xL) / sp, poolY = oy + fy * (p[k] + pl.xL) / sp;
          var site = {
            cascade: cid, step: stepBase + k - 1, steps: nS,
            x: lipX, y: lipY, fx: fx, fy: fy,                 //lip centre (grid cells) and the reach
            halfW: hw, wetWidth: W, discharge: Qz,            //m, m, m3/s
            level: A[k], below: A[k + 1],                     //bed above / below the lip (normalized)
            drop: (A[k] - A[k + 1]) * vS,
            approach: k === 1 ? p[1] - sStart : p[k] - p[k - 1],   //tread length before this lip (m)
            shoulder: shoulder,                               //dry rock shelf each side of the water (m)
            //the first approach's funnel (m back from the lip): halfW at `from`, widening to the
            //full halfW by `full` (null: a rectangle)
            taper: (k === 1 && taper) ? { halfW: hwUpT, from: p[1] - s0, full: p[1] - sFull } : null,
            landing: pl.xL, depth: dT,                        //jet reach (m), tread water depth (m)
            pool: { x: poolX, y: poolY, radius: pl.poolR, kind: kinds[k],
                    depth: kinds[k] === 'lake' ? 0 : P.carveFallPoolK * pl.h,
                    level: kinds[k] === 'dug' ? (touch[k] ? touch[k].level : A[k + 1] + dTN) : lands[k].level }
          };
          out.sites.push(site); byCascade[cid].push(site);
        }
        //the next site that starts within reach below this one's foot is its next step
        var ri = recs.length;
        recs.push({ cascade: cid, nextStep: stepBase + nS, belowN: A[nS + 1], dug: kinds[nS] === 'dug',
                    ex: ox + fx * sEnd / sp, ey: oy + fy * sEnd / sp });
        var lc2 = foot, walked = 0, reachM = Math.max(0, sEnd - sFoot) + linkGapM;
        while(lc2 >= 0 && walked <= reachM){
          if(linkOf[lc2] < 0) linkOf[lc2] = ri;
          var nd = down[lc2];
          if(nd < 0) break;
          walked += _stepLen(lc2, nd, w, sp); lc2 = nd;
        }
        if(basic) out.basic = (out.basic || 0) + 1;
        break;
      }
    }
    for(k = 0; k < byCascade.length; k++){
      var cs = byCascade[k] || [];
      for(var q3 = 0; q3 < cs.length; q3++) cs[q3].steps = cs.length;
    }
    return out;
  }
  function _stepLen(a, b, w, sp){
    var ax = a % w, bx = b % w;
    return (ax !== bx && (a - ax) !== (b - bx)) ? sp * 1.41421356 : sp;
  }

  //attachFallSites(waterfalls, sites, spacing) — a carved site OWNS the fall over its lip. Every
  //run() segment whose top lies within 2.5 m upstream / 1 m downstream of a lip line (or two
  //cells, if more), inside the wet width, belongs to that site. In METRES: on a 0.5 m solve of
  //the exported 1 m tiles the brink rounds over a metre and the top sits 2.2 cells back, and a
  //two-cell window left 7 of falls-lab's 13 falls without their site (2026-09-23).
  //The group becomes ONE fall drawn from the site: top on the lip centre at the tread, bottom at
  //the pool centre at its WATER level, the site's reach as its normal, its wet width. Handing the
  //site to one strand and leaving its neighbours bare exported several crooked sheets per lip
  //(D8 cells: normal 24° off the site's, foot on the pool bed) — sunken-shores' chunks,
  //2026-10-25. Segments with no site (un-carved falls, hand-made cliffs) are left as they are;
  //a-water traces those. Rewrites `waterfalls` in place; returns the number of sited falls.
  //The site whose lip window holds cell (cx, cy), or −1 (attachFallSites' window).
  //The window is the site's own FOOTPRINT (2026-11-11): from the start of its approach to the far
  //side of its pool, across the wet width and both shoulders. Everything that falls in there is
  //that site's water. It was a strip 2.5 m upstream / 1 m downstream of the lip, and a segment
  //found a little further back on the tread (the head of the approach, where the creek steps
  //down onto it) exported as a bare fall of its own beside the site: sunken-shores had a 2.3 m
  //one 4 m behind a carved lip.
  function _siteFor(cx, cy, sites, spacing){
    var best = -1, bestD = Infinity;
    for(var k = 0; k < sites.length; k++){
      var S = sites[k], dx = cx - S.x, dy = cy - S.y;
      var s = dx * S.fx + dy * S.fy, t = -dx * S.fy + dy * S.fx;
      var back = Math.max(2 * spacing, 2.5, (S.approach || 0) + spacing) / spacing;
      var fwd = Math.max(2 * spacing, 1, (S.landing || 0) + (S.pool && S.pool.radius > 0 ? S.pool.radius : 0)) / spacing;
      var side = (S.halfW + (S.shoulder || 0)) / spacing + Math.max(1, 1 / spacing);
      if(s < -back || s > fwd || Math.abs(t) > side) continue;
      var dd = Math.abs(s) + 0.1 * Math.abs(t);
      if(dd < bestD){ bestD = dd; best = k; }
    }
    return best;
  }
  //attachFallSites(waterfalls, sites, spacing, flow) — see above. EVERY SITE THAT CARRIES WATER
  //GETS ITS FALL (2026-11-11), whether or not a run() segment was found over its lip: a site is a
  //lip the carve cut and a pool it dug, and a-water draws a waterfall only where an entry says
  //so. Left to the segments, a step of a staircase whose own segment was merged into the step
  //above (or never found) had no entry: the creek's surface draped down its face as a slab of
  //foam under a proper curtain (Dante, sunken-shores: one cascade exported step 2 of 3 only).
  //`flow` (optional) = { discharge, w, h, minQ }: the solve's discharge grid. With it a site whose
  //lip no longer carries minQ (the river has moved off it) gets no fall. Without it every site does.
  function attachFallSites(waterfalls, sites, spacing, flow){
    if(!waterfalls || !sites || !sites.length) return 0;
    var siteOf = new Int32Array(waterfalls.length), qSum = new Float64Array(sites.length), n = 0, i, k;
    for(i = 0; i < waterfalls.length; i++){
      var f = waterfalls[i], best = _siteFor(f.cx0, f.cy0, sites, spacing);
      siteOf[i] = best;
      if(best >= 0) qSum[best] += f.dischargeM3s || 0;
    }
    var entry = function(St, q){
      var nl = Math.sqrt(St.fx * St.fx + St.fy * St.fy) || 1;
      //drop to the pool's surface: the site's bed-to-bed drop, scaled (vS is not passed in)
      var bedSpan = St.level - St.below;
      var dropW = Math.abs(bedSpan) > 1e-12 ? St.drop * (St.level - St.pool.level) / bedSpan : St.drop;
      return {
        cx0: St.x, cy0: St.y, h0: St.level,
        cx1: St.pool.x, cy1: St.pool.y, h1: St.pool.level,
        widthM: St.wetWidth, dischargeM3s: Math.max(St.discharge || 0, q), dropM: dropW,
        nx: St.fx / nl, ny: St.fy / nl, site: St
      };
    };
    //does the solve still run water over this lip? (the largest discharge within a cell of the
    //lip, ANYWHERE ACROSS ITS WIDTH, and of the line one cell back up the approach). Only round
    //the lip's centre, it missed a 3.5 m lip the compiled ground's creek crossed 1 m off centre
    //(0.25 m cells): the site got no fall and the creek ran off the cliff as a bare sheet of
    //surface (checkerboard-islands' west fall, 2026-12-17).
    var carries = function(St){
      if(!flow || !flow.discharge || !flow.w) return true;
      var Qg = flow.discharge, fw = flow.w, fh = flow.h || Math.floor(Qg.length / fw), top = 0;
      var nl = Math.sqrt(St.fx * St.fx + St.fy * St.fy) || 1, ux = St.fx / nl, uy = St.fy / nl;
      var half = Math.ceil((St.halfW || 0) / spacing);
      for(var b = 0; b <= 1; b++){
        for(var a = -half; a <= half; a++){
          var px = Math.round(St.x - b * ux - a * uy), py = Math.round(St.y - b * uy + a * ux);
          for(var yy = py - 1; yy <= py + 1; yy++) for(var xx = px - 1; xx <= px + 1; xx++){
            if(xx < 0 || yy < 0 || xx >= fw || yy >= fh) continue;
            if(Qg[yy * fw + xx] > top) top = Qg[yy * fw + xx];
          }
        }
      }
      return top >= (flow.minQ > 0 ? flow.minQ : 0);
    };
    var out = [], placed = new Uint8Array(sites.length);
    for(i = 0; i < waterfalls.length; i++){
      k = siteOf[i];
      if(k < 0){ if(waterfalls[i].site) delete waterfalls[i].site; out.push(waterfalls[i]); continue; }
      if(placed[k]) continue;
      placed[k] = 1; n++;
      out.push(entry(sites[k], qSum[k]));
    }
    for(k = 0; k < sites.length; k++){
      if(placed[k] || !sites[k].pool || !carries(sites[k])) continue;
      placed[k] = 1; n++;
      out.push(entry(sites[k], 0));
    }
    waterfalls.length = 0;
    for(i = 0; i < out.length; i++) waterfalls.push(out[i]);
    return n;
  }
  //Sites carved at one grid resolution, read against another (cell centres at (i + 0.5) / n).
  function rescaleFallSites(sites, fromN, toN){
    if(!sites || !fromN || fromN === toN) return sites || [];
    var r = toN / fromN, cv = function(v){ return (v + 0.5) * r - 0.5; };
    return sites.map(function(S){
      var o = Object.assign({}, S, { x: cv(S.x), y: cv(S.y) });
      o.pool = Object.assign({}, S.pool, { x: cv(S.pool.x), y: cv(S.pool.y) });
      return o;
    });
  }

  //A Channels layer's spill forks (run()'s spillForks, grid cells) at another solve resolution: every
  //cell scaled, each path re-traced cell to cell between its scaled points (a fork's path is
  //re-pointed one neighbour at a time) and repeats dropped.
  function rescaleSpillForks(forks, fromN, toN){
    if(!forks || !fromN || fromN === toN) return forks || [];
    var r = toN / fromN, cv = function(p){ return [Math.round((p[0] + 0.5) * r - 0.5), Math.round((p[1] + 0.5) * r - 0.5)]; };
    var path = function(pts){
      var out = [];
      for(var i = 0; i < pts.length; i++){
        var b = cv(pts[i]);
        if(out.length){
          var a = out[out.length - 1], steps = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
          for(var t = 1; t < steps; t++) out.push([Math.round(a[0] + (b[0] - a[0]) * t / steps), Math.round(a[1] + (b[1] - a[1]) * t / steps)]);
          if(steps === 0) continue;
        }
        out.push(b);
      }
      return out;
    };
    return forks.map(function(F){
      var chain = path(F.chain), start = 0;
      if(F.start){                                    //where the scaled path reaches the old start cell
        var s0 = cv(F.chain[F.start]);
        for(var i = 0; i < chain.length; i++) if(chain[i][0] === s0[0] && chain[i][1] === s0[1]){ start = i; break; }
      }
      return Object.assign({}, F, { seed: cv(F.seed), chain: chain, start: start,
                                    main: path(F.main || []), tail: path(F.tail || []) });
    });
  }

  T.WaterSolve.carveChannels = carveChannels;
  T.WaterSolve.rescaleSpillForks = rescaleSpillForks;
  T.WaterSolve.attachFallSites = attachFallSites;
  T.WaterSolve.rescaleFallSites = rescaleFallSites;
  T.WaterSolve._mergeParams = _mergeParams;

  //Water level (m) at which Manning over the GROUND's cross-section through centre i carries q:
  //the ground sampled across the flow (perpendicular to the chord two D8 steps down, which
  //follows the channel rather than D8's zig-zag) out to halfM each side, walled beyond it.
  //The wet span is the run of samples below the level connected to the section's low point.
  //Returns {level, area, top} (m, m², m), or null where there is no section to speak of.
  var _secBuf = null;
  function _sectionFlow(g, down, i, di, w, h, spacing, vScale, q, S, n, halfM, maxDepthM, fallStep){
    //Aim along the D8 step when the next one is a fall: the chord onto the fall face tilts the
    //section forward over the lip, where it found an 18 m hole to fill (A, 2026-09-22).
    var d2 = (down[di] >= 0 && !(fallStep && fallStep[di])) ? down[di] : di;
    var x = i % w, y = (i - x) / w;
    var fx = (d2 % w) - x, fy = ((d2 - d2 % w) / w) - y, fl = Math.sqrt(fx * fx + fy * fy);
    if(!(fl > 0)) return null;
    var px = -fy / fl, py = fx / fl;                           //across the flow, unit (cells)
    var du = 0.5 * spacing;                                    //sample step (m)
    var half = Math.max(1, Math.ceil(halfM / du));
    var N = 2 * half + 1;
    if(!_secBuf || _secBuf.length < N) _secBuf = new Float64Array(N * 2);
    var gs = _secBuf;
    var lo = Infinity, loK = half;
    for(var k = 0; k < N; k++){
      var u = (k - half) * du / spacing;                       //cells
      var sx = x + px * u, sy = y + py * u;
      if(sx < 0) sx = 0; else if(sx > w - 1) sx = w - 1;
      if(sy < 0) sy = 0; else if(sy > h - 1) sy = h - 1;
      var x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
      var ax = sx - x0, ay = sy - y0;
      var gv = (g[y0 * w + x0] * (1 - ax) + g[y0 * w + x1] * ax) * (1 - ay) + (g[y1 * w + x0] * (1 - ax) + g[y1 * w + x1] * ax) * ay;
      gs[k] = gv * vScale;
      if(Math.abs(k - half) * du <= 1.5 * spacing && gs[k] < lo){ lo = gs[k]; loK = k; }
    }
    //Ground below the channel's own low point is not this channel's section (a line reaching
    //over a cliff edge or into the next valley): hold it at the bottom.
    for(k = 0; k < N; k++) if(gs[k] < lo) gs[k] = lo;
    var sqS = Math.sqrt(S);
    var flow = function(L, out){
      var a = loK, b = loK;
      while(a > 0 && gs[a - 1] < L) a--;
      while(b < N - 1 && gs[b + 1] < L) b++;
      var area = 0, per = 0, top = 0;
      for(var k2 = a; k2 < b; k2++){
        var d0 = L - gs[k2], d1 = L - gs[k2 + 1];
        area += 0.5 * (d0 + d1) * du;
        per += Math.sqrt(du * du + (gs[k2 + 1] - gs[k2]) * (gs[k2 + 1] - gs[k2]));
        top += du;
      }
      //The run's ends: a bank crossing (partial sample) or a wall at ±halfM.
      if(a === 0) per += Math.max(0, L - gs[0]); else top += du * 0.5;
      if(b === N - 1) per += Math.max(0, L - gs[N - 1]); else top += du * 0.5;
      if(a === b){ area = 0.5 * (L - gs[a]) * du; top = du; per = du; }
      out.area = area; out.top = top;
      return area > 0 && per > 0 ? (area * Math.pow(area / per, 2 / 3) * sqS / n) : 0;
    };
    var res = {level: 0, area: 0, top: 0};
    var Llo = lo, Lhi = lo + maxDepthM;
    if(flow(Lhi, res) < q) return null;                       //cannot hold it: leave the rectangle
    for(var it = 0; it < 40; it++){
      var mid = 0.5 * (Llo + Lhi);
      if(flow(mid, res) < q) Llo = mid; else Lhi = mid;
      if(Lhi - Llo < 1e-3) break;
    }
    flow(Lhi, res);
    if(!(res.area > 0) || !(res.top > 0)) return null;
    res.level = Lhi;
    return res;
  }

  //_stampFallSiteWater — the water a carved fall site was cut for (run() stage 6c). The D8 stamp
  //does not know the site: it left each plunge pool a still lake at its spill level (the tread's
  //BED) with the tread's own water 0.2-0.3 m above it, water climbing out of every pool (Dante's
  //"bump up", falls-lab B), and a speed field that jumped 1-7 m/s cell to cell along an approach.
  //Over each site's wet width:
  //  - the approach/tread before a lip: the brink drawdown surface (critical depth at the lip,
  //    rising upstream on the tread's own slope), speed q/y along the lip normal, q = Q/W;
  //  - a dug pool: standing at the level its next tread's water starts from (the next step's
  //    approach top, or the creek's own level just past the last pool), slow, toward the lip.
  //Lake and sea landings keep their body's water. Returns the cells written.
  function _stampFallSiteWater(sites, g, wl, depth, velX, velZ, energy, type, body, bodies, w, h, sp, vS, P){
    var written = 0, S0 = Math.max(P.carveMinSlope, P.minChannelSlope);
    var yAt = function(t, d){                                  //drawdown depth d metres up from the lip
      var qw = t.discharge / t.wetWidth, W = t.wetWidth, y = 1.02 * Math.cbrt(qw * qw / GRAVITY), x = 0;
      while(x < d){
        var dx = Math.min(0.25, d - x), R = W * y / (W + 2 * y), v = qw / y;
        var Sf = P.manningN * P.manningN * v * v / Math.pow(R, 4 / 3), Fr2 = v * v / (GRAVITY * y);
        if(Sf <= S0) break;
        y += Fr2 < 1 ? (Sf - S0) / (1 - Fr2) * dx : 0.02 * y;
        x += dx;
      }
      return y;
    };
    //surface (normalized) over the tread d metres up from site t's lip
    var surf = function(t, d){ return t.level + (yAt(t, d) + S0 * d) / vS; };
    //the water's half-width d m back from a lip (the carve's funnel, _carveFallSites)
    var funnelHalf = function(t, d){
      var f = t.taper;
      if(!f || d <= f.full) return t.halfW;
      var u = Math.max(0, Math.min(1, (f.from - d) / Math.max(f.from - f.full, 1e-6)));
      return f.halfW + (t.halfW - f.halfW) * u * u * (3 - 2 * u);
    };
    var byCascade = {};
    for(var k = 0; k < sites.length; k++){ var c = sites[k].cascade; (byCascade[c] = byCascade[c] || [])[sites[k].step] = sites[k]; }
    var dry = function(j){
      if(wl[j] < 0) return;
      wl[j] = -1; depth[j] = 0; velX[j] = 0; velZ[j] = 0; energy[j] = 0; type[j] = 0; written++;
    };
    var put = function(j, lvl, vx, vz, e){
      if(!(lvl > g[j])) return;
      wl[j] = lvl; depth[j] = (lvl - g[j]) * vS;
      velX[j] = vx; velZ[j] = vz;
      if(e == null){
        var Fr = Math.sqrt(vx * vx + vz * vz) / Math.sqrt(GRAVITY * Math.max(depth[j], 0.02));
        e = Math.min(1, Fr / P.froudeWhitewater);
      }
      energy[j] = e;
      type[j] = e >= P.whitewaterTypeAt ? P.typeWhitewater : P.typeRiver;
      written++;
    };
    var cellsOf = null;
    for(k = 0; k < sites.length; k++){
      var t = sites[k], hwC = t.halfW / sp, qw = t.discharge / t.wetWidth;
      var next = byCascade[t.cascade] && byCascade[t.cascade][t.step + 1];
      var reach = Math.max(t.approach, 0) + 1, poolR = t.pool ? t.pool.radius : 0;
      var ext = Math.ceil((Math.max(reach, t.landing + poolR) + t.halfW + poolR) / sp) + 2;
      //the pool stands where the water past it starts: the next approach's top, else the creek
      var poolLvl = null;
      if(t.pool && t.pool.kind === 'dug'){
        if(next) poolLvl = surf(next, next.approach);
        else {
          var ex = Math.round(t.x + t.fx * (t.landing + poolR + 1) / sp), ey = Math.round(t.y + t.fy * (t.landing + poolR + 1) / sp);
          var je = (ex >= 0 && ey >= 0 && ex < w && ey < h) ? ey * w + ex : -1;
          poolLvl = (je >= 0 && wl[je] > 0) ? wl[je] : t.pool.level;
        }
      }
      //The approach is the glassy tongue before a brink, not whitewater: the Froude number does
      //climb to 1 at the lip, but the water is accelerating smoothly, and energy from it put a
      //band of foam on the approach that stopped dead at the sheet (Dante, falls-lab A,
      //2026-09-23). It keeps the creek's own energy where the approach begins and calms to 0 at
      //the lip.
      var ex0 = Math.round(t.x - t.fx * (t.approach + 1) / sp), ey0 = Math.round(t.y - t.fy * (t.approach + 1) / sp);
      var eUp = (ex0 >= 0 && ey0 >= 0 && ex0 < w && ey0 < h && wl[ey0 * w + ex0] >= 0) ? Math.min(energy[ey0 * w + ex0], P.whitewaterTypeAt - 0.05) : 0;
      var bx = Math.round(t.x), by = Math.round(t.y), touched = {};
      //...and never below the rim of the hollow it fills: the auto-lake the re-solve found there
      //spills at that rim, so a site's older pool level under it stood a second surface 0.7 m
      //down inside one pond, and the creek that leaves over the rim began cut off from it
      //(sunken-shores 462,767, 2026-10-25: the "notch" at the base of a fall).
      if(poolLvl != null){
        for(var y0 = Math.max(0, by - ext); y0 <= Math.min(h - 1, by + ext); y0++){
          for(var x0 = Math.max(0, bx - ext); x0 <= Math.min(w - 1, bx + ext); x0++){
            var j0 = y0 * w + x0, b0 = body[j0];
            if(b0 < 0 || !bodies[b0] || !bodies[b0].auto || !(bodies[b0].level > poolLvl)) continue;
            var dx0 = x0 - t.x, dy0 = y0 - t.y, sM0 = (dx0 * t.fx + dy0 * t.fy) * sp, tM0 = (-dx0 * t.fy + dy0 * t.fx) * sp;
            var tSt0 = Math.max(0, Math.abs(tM0) - Math.max(0, t.halfW - 1));
            if(sM0 > 0 && Math.sqrt((sM0 - t.landing) * (sM0 - t.landing) + tSt0 * tSt0) <= poolR) poolLvl = bodies[b0].level;
          }
        }
      }
      for(var y = Math.max(0, by - ext); y <= Math.min(h - 1, by + ext); y++){
        for(var x = Math.max(0, bx - ext); x <= Math.min(w - 1, bx + ext); x++){
          var dx = x - t.x, dy = y - t.y, sM = (dx * t.fx + dy * t.fy) * sp, tM = (-dx * t.fy + dy * t.fx) * sp;
          var j = y * w + x;
          //a pool the carve dug is an auto-lake of the re-solve: part of the site, not a lake
          var own = body[j] < 0 || (bodies[body[j]] && bodies[body[j]].auto);
          //the shoulders are dry rock: the D8 discs left films and pools on them (falls-lab B's
          //approach, E's lip), which drew as flat shards of creek beside the fall
          var shoulderW = t.shoulder || 0;
          if(shoulderW > 0 && Math.abs(tM) > t.halfW + 0.5 && Math.abs(tM) <= t.halfW + shoulderW && own && wl[j] >= 0 &&
             sM >= -t.approach && sM <= (poolLvl != null ? t.landing + poolR : 1)){
            var tSt3 = Math.max(0, Math.abs(tM) - Math.max(0, t.halfW - 1));
            var inPoolDisc = poolLvl != null && Math.sqrt((sM - t.landing) * (sM - t.landing) + tSt3 * tSt3) <= poolR;
            if(!inPoolDisc){ wl[j] = -1; depth[j] = 0; velX[j] = 0; velZ[j] = 0; energy[j] = 0; type[j] = 0; written++; continue; }
          }
          if(sM <= 0 && sM >= -t.approach && Math.abs(tM) <= t.halfW && own){
            //q over the water actually standing here (a linked step's approach reaches back over
            //the pool above, metres deep); in the funnel, Q over its own width there, and its
            //shoulders dry
            var d = -sM, lv0 = surf(t, d), hl = funnelHalf(t, d);
            if(Math.abs(tM) > hl + 0.5 && !(lv0 > g[j])){ dry(j); continue; }
            //...but only the BRINK ROW stands over a face. A lip square to neither axis nor a
            //diagonal (past carveFallAxisSnapDeg) rasterizes as a staircase, its real edge up to
            //a metre and a half behind the lip line, and this surface filled the whole strip:
            //slabs of creek 5-9 m deep in the air over the cliff, a hood the sheet burst up
            //through (Dante 2026-11-26, two falls at 19° and 25° off axis: "shoot up and bend
            //before coming down"; the solve grid read 7.9 m of water over a 9.5 m bed).
            //The cells within a cell of the line keep it — a-water reads the brink there (the
            //note below) — and behind them, near the lip, ground that has fallen away under the
            //surface by more than fallSiteBrinkStandM (or 3x the tread's depth) is dry.
            if(d > sp && d < Math.min(2, 0.6 * t.approach) &&
               (lv0 - g[j]) * vS > Math.max(P.fallSiteBrinkStandM, 3 * (t.depth || 0))){ dry(j); continue; }
            //(Compile re-solves on the height tiles, which round the sheer lip over a texel, so this
            //surface also stands metres deep over the top of the face there. LEFT ON PURPOSE: a-water
            //sizes the sheet and its lead-in from the water at the brink, and drying it tore the
            //sheet's top and narrowed it (sunken-shores 496,638, Dante 2026-10-26). It sits behind
            //the sheet.)
            var v = (hl < t.halfW ? t.discharge / (2 * hl) : qw) / Math.max((lv0 - g[j]) * vS, 0.05);
            var uA = Math.min(1, d / Math.max(t.approach, 1e-3));
            put(j, lv0, t.fx * v, t.fy * v, eUp * uA * uA * (3 - 2 * uA));
          } else if(poolLvl != null && sM > 0){
            //the disc, and the whole wet width over the pool's reach (the tread beside the disc
            //lies under the pool's surface too; left dry, it stood 0.3 m under water next door)
            var tSt2 = Math.max(0, Math.abs(tM) - Math.max(0, t.halfW - 1));
            var pr = Math.sqrt((sM - t.landing) * (sM - t.landing) + tSt2 * tSt2);
            if(pr > poolR && !(Math.abs(tM) <= t.halfW && sM <= t.landing + poolR)) continue;
            if(Math.abs(tM) > t.halfW + 0.5 * (t.shoulder || 0)) continue;
            if(body[j] >= 0 && bodies[body[j]] && bodies[body[j]].kind === 'ocean') continue;
            var dep = (poolLvl - g[j]) * vS, vp = dep > 0.05 ? Math.min(qw / dep, 1) : 0;
            //the face, above the pool; past the landing the rim is where the pool spills on into
            //the creek, and drying it cut the pool off (D's lower pool, 2026-09-23)
            if(!(poolLvl > g[j]) && body[j] < 0){ if(sM <= t.landing) dry(j); continue; }
            put(j, poolLvl, t.fx * vp, t.fy * vp, body[j] >= 0 ? energy[j] : null);
            if(body[j] >= 0 && bodies[body[j]] && bodies[body[j]].auto) touched[body[j]] = 1;
          } else if(poolLvl == null && sM > 0 && sM <= t.landing + 1 && Math.abs(tM) <= t.halfW + (t.shoulder || 0) && body[j] < 0){
            //Landing in a lake or the sea: between the lip and the water is the face. The D8 stamp
            //left its fall cells wet at the creek's depth there, and a 1 m texel over them stood
            //metres of water on the rock (a chunk of "lake floating in the sky", Dante 2026-09-23).
            dry(j);
          }
        }
      }
      //...and the whole of that pool stands at one level, past the disc to its rim: EVERY cell of
      //the body, not just the site's window (a pond longer than the window kept its old level
      //beyond it, one body with two surfaces).
      for(var b in touched){
        if(bodies[b].level < poolLvl) bodies[b].level = poolLvl;
        if(!cellsOf) cellsOf = _cellsByBody(body, w * h);
        var cl = cellsOf[b] || [];
        for(var ci = 0; ci < cl.length; ci++){
          j = cl[ci];
          if(!(wl[j] >= poolLvl - 1e-7)){
            var dp2 = (poolLvl - g[j]) * vS, vp2 = dp2 > 0.05 ? Math.min(qw / dp2, 1) : 0;
            put(j, poolLvl, t.fx * vp2, t.fy * vp2);
          }
        }
      }
    }
    return written;
  }

  //_mergeSideBySide — falls that are one fall: lips side by side on the same face (closer than
  //their half-widths plus fallMergeGapM, offset across the flow rather than along it, facing
  //within 45°, tops within half the smaller drop of each other's height). Parallel paths down one cliff, or both arms of a fork going over the same
  //edge, each made a sheet of their own. The merged fall carries the summed discharge, spans the
  //lips across the flow and stands at the middle of that span; the strongest one sets the rest.
  var fallMergeGapM = 3;
  function _mergeSideBySide(falls, spacing, vScale, w, h, g){
    var m = falls.length, parent = [], a, b;
    if(m < 2) return falls;
    for(a = 0; a < m; a++) parent.push(a);
    var root = function(x){ while(parent[x] !== x){ parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    var cos45 = Math.SQRT1_2;
    for(a = 0; a < m; a++){
      var A = falls[a];
      for(b = a + 1; b < m; b++){
        var Bf = falls[b];
        var dM = Math.sqrt((A.cx0 - Bf.cx0) * (A.cx0 - Bf.cx0) + (A.cy0 - Bf.cy0) * (A.cy0 - Bf.cy0)) * spacing;
        if(dM > 0.5 * (A.widthM + Bf.widthM) + fallMergeGapM) continue;
        if(A.nx * Bf.nx + A.ny * Bf.ny < cos45) continue;
        //side by side, not one below the other (a staircase's steps are separate falls)
        var alongM = Math.abs((Bf.cx0 - A.cx0) * A.nx + (Bf.cy0 - A.cy0) * A.ny) * spacing;
        if(alongM > Math.max(2, 1.5 * spacing)) continue;
        if(Math.abs(A.h0 - Bf.h0) * vScale > 0.5 * Math.min(A.dropM, Bf.dropM)) continue;
        var ra = root(a), rb = root(b);
        if(ra !== rb) parent[rb] = ra;
      }
    }
    var groups = {};
    for(a = 0; a < m; a++){ var r = root(a); (groups[r] || (groups[r] = [])).push(falls[a]); }
    var out = [];
    for(var key in groups){
      var gr = groups[key];
      if(gr.length === 1){ out.push(gr[0]); continue; }
      var rep = gr[0], qSum = 0;
      for(a = 0; a < gr.length; a++){ qSum += gr[a].dischargeM3s; if(gr[a].dischargeM3s > rep.dischargeM3s) rep = gr[a]; }
      //Span across the flow, in metres along the rep's lip line (−ny, nx) from its top.
      var lx = -rep.ny, ly = rep.nx, lo = Infinity, hi = -Infinity;
      for(a = 0; a < gr.length; a++){
        var p = ((gr[a].cx0 - rep.cx0) * lx + (gr[a].cy0 - rep.cy0) * ly) * spacing;
        lo = Math.min(lo, p - 0.5 * gr[a].widthM); hi = Math.max(hi, p + 0.5 * gr[a].widthM);
      }
      var mid = 0.5 * (lo + hi) / spacing;
      var sx = Math.round(lx * mid), sy = Math.round(ly * mid);
      var clampX = function(v){ return Math.max(0, Math.min(w - 1, v)); }, clampY = function(v){ return Math.max(0, Math.min(h - 1, v)); };
      //The shifted lip and foot are other cells: read their heights there, not the rep's.
      var mx0 = clampX(rep.cx0 + sx), my0 = clampY(rep.cy0 + sy), mx1 = clampX(rep.cx1 + sx), my1 = clampY(rep.cy1 + sy);
      var mh0 = g ? Math.max(g[my0 * w + mx0], rep.h1) : rep.h0, mh1 = g ? Math.min(g[my1 * w + mx1], mh0) : rep.h1;
      out.push({
        cx0: mx0, cy0: my0, h0: mh0,
        cx1: mx1, cy1: my1, h1: mh1,
        widthM: hi - lo, dischargeM3s: qSum, dropM: g ? (mh0 - mh1) * vScale : rep.dropM, nx: rep.nx, ny: rep.ny, merged: gr.length
      });
    }
    return out;
  }

  //_chamferDT — per cell, the distance (cells, chamfer 1/√2) to the nearest cell where seed(i).
  function _chamferDT(w, h, seed){
    var n = w * h, D = new Float32Array(n), BIG = 1e9, R2 = 1.41421356, x, y, i, v;
    for(i = 0; i < n; i++) D[i] = seed(i) ? 0 : BIG;
    for(y = 0; y < h; y++) for(x = 0; x < w; x++){
      i = y * w + x; v = D[i];
      if(!v) continue;
      if(x > 0 && D[i - 1] + 1 < v) v = D[i - 1] + 1;
      if(y > 0){
        if(D[i - w] + 1 < v) v = D[i - w] + 1;
        if(x > 0 && D[i - w - 1] + R2 < v) v = D[i - w - 1] + R2;
        if(x < w - 1 && D[i - w + 1] + R2 < v) v = D[i - w + 1] + R2;
      }
      D[i] = v;
    }
    for(y = h - 1; y >= 0; y--) for(x = w - 1; x >= 0; x--){
      i = y * w + x; v = D[i];
      if(!v) continue;
      if(x < w - 1 && D[i + 1] + 1 < v) v = D[i + 1] + 1;
      if(y < h - 1){
        if(D[i + w] + 1 < v) v = D[i + w] + 1;
        if(x < w - 1 && D[i + w + 1] + R2 < v) v = D[i + w + 1] + R2;
        if(x > 0 && D[i + w - 1] + R2 < v) v = D[i + w - 1] + R2;
      }
      D[i] = v;
    }
    return D;
  }

  //_wideEnough — the ground under `level` that a disc `rC` cells in radius can cover without
  //touching a bank (ground at or above level, or painted dry): a morphological OPENING. Testing
  //the distance to the bank per cell kept only the middle stripe of a wide channel, and the cells
  //along its banks then poured sideways out of the lake. 1 = wide enough. The map edge is no bank.
  //`floor` (optional): ground below it is a bank too, so the disc has to fit the band the arm may
  //actually fill. Against `level` alone the whole flank below it fit a disc, and the 27 m crater's
  //arm ran round the mountain along its contour, pouring a fall off every gully (sunken-shores,
  //2026-10-26).
  function _wideEnough(g, w, h, level, dryMask, rC, floor){
    var n = w * h, out = new Uint8Array(n), i;
    var lo = floor != null ? floor : -Infinity;
    var bank = function(c){ return g[c] >= level || g[c] < lo || (dryMask && dryMask[c]); };
    var Db = _chamferDT(w, h, bank);
    var Dc = _chamferDT(w, h, function(c){ return Db[c] >= rC; });
    for(i = 0; i < n; i++) if(!bank(i) && Dc[i] <= rC + 0.5) out[i] = 1;
    return out;
  }

  //Per body id, the list of its cells.
  function _cellsByBody(body, n){
    var out = {};
    for(var i = 0; i < n; i++){
      var b = body[i];
      if(b < 0) continue;
      (out[b] || (out[b] = [])).push(i);
    }
    return out;
  }

  //_brinkDrawdown — how deep the water may stand upstream of each fall. At a free overfall the
  //flow passes through critical depth at the brink; upstream of it, on a mild or flat reach, the
  //surface rises along the M2 drawdown curve toward the reach's normal depth, never above it
  //(gradually-varied flow, Chow 1959 ch. 9: dy/dx = (S0 - Sf) / (1 - Fr²), integrated upstream
  //from y = yc at the lip in a rectangular section widthK·√Q wide, Manning friction). Returns
  //Float32 depth caps per cell (Infinity where no fall is near; `.lip` marks the brink cells, whose
  //depth this also floors). Without it, Manning on a flat
  //approach (whose reach slope stops at the lip) stood water metres deep behind every lip.
  function _brinkDrawdown(g, down, Q, body, fallStep, n, w, spacing, vScale, P){
    var cap = new Float32Array(n).fill(Infinity), upM = new Int32Array(n).fill(-1), i, j;
    cap.lip = new Uint8Array(n);                               //the cells AT a brink
    for(i = 0; i < n; i++){
      if(Q[i] < P.minRiverDischarge || body[i] >= 0 || (j = down[i]) < 0) continue;
      if(upM[j] < 0 || Q[i] > Q[upM[j]]) upM[j] = i;
    }
    var nn = P.manningN;
    for(var L = 0; L < n; L++){
      if(!fallStep[L] || body[L] >= 0 || Q[L] < P.minRiverDischarge) continue;
      if(upM[L] >= 0 && fallStep[upM[L]]) continue;            //not the run's top: its lip is upstream
      var q0 = Q[L], W = _riverWidthM(q0, P, spacing);
      var qw = q0 / W, yc = Math.cbrt(qw * qw / GRAVITY);
      var y = 1.02 * yc;                                      //just off the singular point
      if(y < cap[L]) cap[L] = y;
      cap.lip[L] = 1;
      var c = L, dist = 0;
      while(upM[c] >= 0 && dist < P.brinkReachM){
        var u = upM[c];
        if(fallStep[u]) break;                                 //another fall's face: its own curve
        var ux = u % w, cx = c % w;
        var dx = (ux !== cx && (u - ux) !== (c - cx)) ? spacing * 1.41421356 : spacing;
        var S0 = (g[u] - g[c]) * vScale / dx;
        if(S0 < 0) S0 = 0;
        var qu = Q[u] / W, done = false;
        for(var sub = 0, nSub = Math.max(1, Math.ceil(dx / 0.25)); sub < nSub; sub++){
          var R = W * y / (W + 2 * y), v = qu / y;
          var Sf = nn * nn * v * v / Math.pow(R, 4 / 3), Fr2 = v * v / (GRAVITY * y);
          if(Sf <= S0 || Fr2 >= 1){ done = Sf <= S0; if(done) break; y *= 1.02; continue; }
          y += (Sf - S0) / (1 - Fr2) * (dx / nSub);
        }
        dist += dx;
        if(done) break;                                        //at normal depth: Manning takes over
        if(y < cap[u]) cap[u] = y;
        c = u;
      }
    }
    return cap;
  }

  //Is the flow step i -> di a waterfall cell? It must drop at least 0.5 m (per metre of cell,
  //below 1 m cells), and the bed must be
  //steeper than slopeFallTan ALONG THE FLOW. The step itself is one measure of that, but D8
  //zig-zags on a straight chute: a diagonal step measures a 35° face as 0.63 m over 1.41 m =
  //24°, the run of fall cells splits there, and each piece falls under waterfallMinDropM and
  //is culled (falls-lab D, and island-sholes' steep island: water left on 45-53° faces as a
  //flowing surface that a heightfield cannot draw). So also take the bed gradient (central
  //differences at i) projected on the chord to the cell two steps downstream, which follows
  //the chute rather than the zig-zag and, unlike the plain gradient, ignores a channel's steep
  //side walls.
  function _isFallStep(g, down, i, di, w, h, spacing, vScale, dropM, stepM, slopeFallTan){
    //The 0.5 m minimum drop rejects noise on 1 m cells, where any face past 30° drops 0.58 m
    //anyway. On a finer grid it is the slope test instead: at 0.5 m cells a 45° face drops 0.5 m
    //per cell and a 35° face 0.35 m, so only faces past 45° were falls (falls-lab D baked with
    //NO falls at resolution 2048). Scaled with the cell below 1 m.
    if(dropM < 0.5 * Math.min(1, spacing)) return false;
    if(dropM / stepM > slopeFallTan) return true;
    var d2 = down[di] >= 0 ? down[di] : di;
    var x = i % w, y = (i - x) / w, x2 = d2 % w, y2 = (d2 - x2) / w;
    var dx = x2 - x, dy = y2 - y, len = Math.sqrt(dx * dx + dy * dy);
    if(len === 0) return false;
    var xl = x > 0 ? i - 1 : i, xr = x < w - 1 ? i + 1 : i;
    var yu = y > 0 ? i - w : i, yd = y < h - 1 ? i + w : i;
    var gx = xr !== xl ? (g[xr] - g[xl]) / ((xr - xl) * spacing) : 0;
    var gy = yd !== yu ? (g[yd] - g[yu]) / (((yd - yu) / w) * spacing) : 0;
    var along = -(gx * dx + gy * dy) / len * vScale;     //metres per metre, downhill positive
    return along > slopeFallTan;
  }

  //Channel slope over up to `cells` steps down the flow path from i, on the height field
  //hN (normalized). Returns metres per metre, floored at minSlope.
  //stopAt (optional): cells whose step is a fall; the reach ends at the lip instead of
  //averaging the drop in (the cell that IS a fall still measures its own step).
  function _reachSlope(hN, down, i, w, spacing, vScale, cells, minSlope, stopAt){
    var cur = i, len = 0, steps = 0;
    while(steps < cells){
      var nx = down[cur];
      if(nx < 0) break;
      if(stopAt && steps > 0 && stopAt[cur]) break;
      var ax = cur % w, bx = nx % w;
      len += (ax !== bx && (cur - ax) !== (nx - bx)) ? spacing * 1.41421356 : spacing;
      cur = nx; steps++;
    }
    if(len <= 0) return minSlope;
    return Math.max(minSlope, Math.max(0, (hN[i] - hN[cur]) * vScale) / len);
  }

  function _cellIndex(cx, cy, w, h){
    var x = Math.round(cx), y = Math.round(cy);
    if(x < 0 || x >= w || y < 0 || y >= h) return -1;
    return y * w + x;
  }

  //A painted lake's OWN paint. Lake paint is per layer, so one layer holding two lake markers
  //hands both of them the union of every patch painted on it, and the fill seeds at the
  //region's lowest ground: on island-sholes-redux (2026-10-16) the 20 m crater lake seeded in
  //the 7 m lake's disc 500 m away and stood there at 20 m, and the 7 m lake got 27 m² of the
  //crater. This keeps the 8-connected patch under the marker, or the patch nearest it when
  //the marker sits off the paint. A single patch comes back as the region itself.
  function _markerPatch(reg, w, h, at){
    var n = w * h, i, start = -1;
    if(at >= 0 && reg[at]) start = at;
    else if(at >= 0){
      var ax = at % w, ay = (at - ax) / w, best = Infinity;
      for(i = 0; i < n; i++){
        if(!reg[i]) continue;
        var dx = i % w - ax, dy = (i - i % w) / w - ay, d2 = dx * dx + dy * dy;
        if(d2 < best){ best = d2; start = i; }
      }
    }
    if(start < 0) return reg;
    var out = new Uint8Array(n), stack = [start], kept = 1, total = 0;
    out[start] = 1;
    while(stack.length){
      var c = stack.pop(), cx = c % w, cy = (c - cx) / w;
      for(var k = 0; k < 8; k++){
        var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        var j = ny * w + nx;
        if(!reg[j] || out[j]) continue;
        out[j] = 1; kept++; stack.push(j);
      }
    }
    for(i = 0; i < n; i++) if(reg[i]) total++;
    return kept === total ? reg : out;
  }
})();
