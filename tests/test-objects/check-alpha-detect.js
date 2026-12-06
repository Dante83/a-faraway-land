//check-alpha-detect — deciding that an imported mesh is an alpha-cut card.
//
//THE INVARIANT: a texture whose alpha carries the shape (grass, leaves, a chain-link fence) turns
//the material into a cutout, an opaque texture is left alone, and an explicit user setting is
//never overwritten. Get the first wrong and grass imports as solid rectangles that cast solid
//rectangles; get the second wrong and every ordinary prop is needlessly alpha-tested; get the
//third wrong and the importer argues with the person using it.
//
//The pixel read is stubbed at the canvas boundary — what's under test is the THRESHOLD and the
//policy around it, not the browser's image decoder.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OM = ALand.runtime.ObjectMaterial;

//A fake 2D canvas whose getImageData replays whatever alpha pattern the "image" declares.
//`img.clearFraction` is the share of texels that are see-through.
global.document = {
  createElement: function(){
    var src = null;
    return {
      width: 0, height: 0,
      getContext: function(){
        return {
          drawImage: function(img){ src = img; },
          getImageData: function(x, y, w, h){
            var n = w * h, data = new Uint8ClampedArray(n * 4);
            var clear = Math.round(n * ((src && src.clearFraction) || 0));
            for(var i = 0; i < n; i++){
              data[i * 4 + 3] = i < clear ? 0 : 255;
            }
            return { data: data };
          }
        };
      }
    };
  }
};

function tex(clearFraction){ return { image: { width: 512, height: 512, clearFraction: clearFraction } }; }

//--- 1. the threshold --------------------------------------------------------------------------
C.check(OM.textureHasAlpha(tex(0)) === false, 'a fully opaque texture is not a cutout');
C.check(OM.textureHasAlpha(tex(0.01)) === false,
        'a 1% soft fringe is antialiasing on an opaque texture, not a cutout');
C.check(OM.textureHasAlpha(tex(0.30)) === true, 'a 30%-empty texture is a cutout');
C.check(OM.textureHasAlpha(tex(0.80)) === true, 'a mostly-empty grass card is very much a cutout');

//--- 2. nothing decoded yet ---------------------------------------------------------------------
//This is why the FBX path only asks after its LoadingManager settles: parse() returns
//synchronously but the images land later, and an undecoded texture must not read as "opaque".
C.check(OM.textureHasAlpha(null) === false, 'no texture → not a cutout');
C.check(OM.textureHasAlpha({ image: null }) === false, 'a texture whose image has not arrived → not a cutout');
C.check(OM.textureHasAlpha({ image: { width: 0, height: 0 } }) === false, 'a zero-sized image → not a cutout');

//--- 3. what the conversion actually does --------------------------------------------------------
function fakeScene(materials){
  return { traverse: function(fn){ materials.forEach(function(m){ fn({ isMesh: true, material: m }); }); } };
}
var m = { map: tex(0.6), alphaTest: 0, transparent: true, side: 0 };
C.check(OM.autoCutoutScene(fakeScene([m])) === true, 'a grass material converts');
C.check(m.alphaTest === 0.5, 'alphaTest is set, which is what punches the holes in the depth pass');
C.check(m.transparent === false, 'transparent is cleared — cutouts sort correctly as opaque, blended ones do not');
C.check(m.side === 2 /* THREE.DoubleSide */, 'a leaf card is drawn from both faces');

var opaque = { map: tex(0), alphaTest: 0, transparent: false, side: 0 };
C.check(OM.autoCutoutScene(fakeScene([opaque])) === false, 'an opaque material is left alone');
C.check(opaque.alphaTest === 0 && opaque.side === 0, '…completely alone');

//An author who already set a cutoff knows better than the heuristic.
var preset = { map: tex(0.6), alphaTest: 0.25, transparent: true, side: 0 };
OM.autoCutoutScene(fakeScene([preset]));
C.check(preset.alphaTest === 0.25, 'an existing alphaTest is not overwritten');

//alphaMap wins over map — that's three's own precedence, and the shadow caster reads it too.
var viaAlphaMap = { map: tex(0), alphaMap: tex(0.7), alphaTest: 0, transparent: false, side: 0 };
C.check(OM.autoCutoutScene(fakeScene([viaAlphaMap])) === true, 'a dedicated alphaMap is detected even when the base colour is opaque');

//--- 4. the asset-level policy -------------------------------------------------------------------
//occlusion:'foliage' is the load-bearing side effect — it is what makes ObjectInstancer's cutout
//pass engage (leaf-shaped rather than crate-shaped shadows) and what the light bake reads to
//trace foliage as a medium instead of a wall.
var asset = { scene: fakeScene([{ map: tex(0.6), alphaTest: 0, transparent: true, side: 0 }]), config: {} };
C.check(OM.autoCutout(asset) === true, 'a grass asset is recognised');
C.check(asset.config.occlusion === 'foliage', "…and defaults to 'foliage' so its shadow is leaf-shaped");
C.check(OM.autoCutout(asset) === false, 'running twice is a no-op — the decision is made once');

//The one thing it must never do: argue with the user.
var chosen = { scene: fakeScene([{ map: tex(0.9), alphaTest: 0, transparent: true, side: 0 }]),
               config: { occlusion: 'solid' } };
OM.autoCutout(chosen);
C.check(chosen.config.occlusion === 'solid', 'an explicitly chosen occlusion is never overridden');

var noScene = { scene: null, config: {} };
C.check(OM.autoCutout(noScene) === false, 'an asset that failed to parse is not a cutout');

//--- 5. hand-assigned maps must still be able to trigger the cutout ---------------------------------
//The once-only rule above is right at import time and would be wrong afterwards: assigning an
//albedo by hand in the Materials tab is precisely the moment an alpha channel first becomes
//readable on an asset that imported with none. Two things make that work.
//
//First, the latch only closes on a SUCCESSFUL conversion — a check that found nothing leaves the
//asset open to being checked again. That covers the common case exactly: an FBX whose textures
//never resolved has its dead maps swept, converts nothing, and stays eligible.
var lateMat = { map: null, alphaTest: 0, transparent: true, side: 0 };
var late = { scene: fakeScene([lateMat]), config: {} };
C.check(OM.autoCutout(late) === false, 'an asset that imported with no usable map is not a cutout');
C.check(!late.config._autoCutoutDone, '…and is NOT latched — there was no decision to remember');
lateMat.map = tex(0.7);                    //the user assigns a real grass albedo
C.check(OM.autoCutout(late) === true, 'a later hand-assigned albedo is recognised');
C.check(late.config.occlusion === 'foliage', "…and the asset picks up 'foliage' occlusion from it");

//Second, for an asset that DID latch, ObjectLibrary clears the flag before re-running — otherwise
//replacing the albedo on an already-converted asset could never be re-evaluated.
var relatch = { scene: fakeScene([{ map: tex(0.6), alphaTest: 0, transparent: true, side: 0 }]),
                config: {} };
OM.autoCutout(relatch);
C.check(relatch.config._autoCutoutDone === true, 'a successful conversion DOES latch');
relatch.config._autoCutoutDone = false;    //what setMaterialTexture does before re-running
C.check(OM.autoCutout(relatch) === false,
        'clearing the latch re-opens the check (nothing left to convert here — alphaTest is already set)');

//--- 6. THE DECISION ITSELF, against a histogram ------------------------------------------------
//A false positive here DELETES GEOMETRY: alphaTest 0.5 on a material whose alpha never reaches
//0.5 discards every face wearing it, silently, and only that one material — so the model comes
//back with holes rather than missing outright. That is the "part of my imported mesh isn't
//rendered" report this section exists for.
function hist(opaquePct, clearPct, midPct){
  const total = 10000;
  return { opaque: Math.round(total * opaquePct), clear: Math.round(total * clearPct),
           mid: Math.round(total * midPct), total: total };
}
C.check(OM.alphaIsCutout(hist(1.00, 0, 0)) === false, 'a fully opaque texture is not a cutout');
C.check(OM.alphaIsCutout(hist(0.98, 0, 0.02)) === false,
        'an opaque texture with a 2% antialiased fringe is not a cutout');

//THE REGRESSION. A junk / near-empty alpha channel — very common out of TGA and PNG exporters
//that write a garbage 4th channel — used to satisfy "more than 5% is non-opaque" and take the
//whole material with it.
C.check(OM.alphaIsCutout(hist(0, 1.00, 0)) === false,
        'REGRESSION: a uniformly transparent junk alpha channel is NOT a cutout — nothing would survive the cut');
C.check(OM.alphaIsCutout(hist(0.005, 0.99, 0.005)) === false,
        '…nor is one with a few stray opaque pixels');

//A soft gradient is TRANSLUCENCY (glass, a smoke card, a fading decal). Cutting it at 0.5
//destroys it, so it has to be told apart from a mask.
C.check(OM.alphaIsCutout(hist(0.05, 0.05, 0.90)) === false,
        'a smooth alpha gradient is translucency, not a cutout');

//And the things that genuinely ARE cutouts, including the sparse case — a grass card is mostly
//gap, so the "something survives" bar has to stay low enough to let it through.
C.check(OM.alphaIsCutout(hist(0.60, 0.40, 0)) === true, 'a bimodal 60/40 mask is a cutout');
C.check(OM.alphaIsCutout(hist(0.13, 0.85, 0.02)) === true,
        'a SPARSE grass mask (13% opaque) is still a cutout — the bar must not throw out real foliage');
C.check(OM.alphaIsCutout(hist(0.03, 0.95, 0.02)) === true, 'and so is a very fine chain-link fence');

C.check(OM.alphaIsCutout(null) === false, 'no histogram → not a cutout');
C.check(OM.alphaIsCutout({ opaque: 0, clear: 0, mid: 0, total: 0 }) === false,
        'an empty histogram → not a cutout');

//--- 7. one cutout state, written once ------------------------------------------------------------
//There are two entry points — autoCutoutScene at import and ObjectInstancer._foliageCutout at the
//moment of placement — and they used to write DIFFERENT states. The placement one set shadowSide
//but not side, so an asset that only reached cutout there kept single-sided cards and lost half
//its blades the instant it was placed. Both now go through applyCutout.
//
//THE THIRD DIVERGENCE, and the expensive one. three's GLTFLoader turns `alphaMode: "BLEND"` —
//how every foliage glTF ships its leaves — into `transparent: true, depthWrite: FALSE`. Correct
//for a blended surface; catastrophic once we flip `transparent` off, because the material is then
//in the OPAQUE pass writing no depth, so the terrain drawn afterwards paints straight over it.
//The reported symptom was leaves visible against the SKY and missing wherever the ground was
//behind them, with whole patches flicking back as the camera turned (the opaque pass is
//distance-sorted, so which terrain tiles land after the bushes changes with the view).
{
  //Exactly what GLTFLoader hands us for a leaf material.
  const m = { alphaTest: 0, transparent: true, depthWrite: false, side: 0,
              shadowSide: undefined, userData: {} };
  OM.applyCutout(m, 0.5);
  C.check(m.alphaTest === 0.5, 'applyCutout sets the test that punches the holes');
  C.check(m.transparent === false, '…clears blending, so cutouts sort as opaque');
  C.check(m.depthWrite === true,
    'REGRESSION: …and RESTORES depthWrite, or an opaque leaf card is overpainted by the terrain ' +
    'behind it and survives only against the sky');
  C.check(m.side === 2 /* DoubleSide */, '…draws both faces of a leaf card');
  C.check(m.shadowSide === 2, '…AND casts from both, which is the half-a-canopy bug');
  C.check(m.userData._alandCutout === true, '…and latches, so re-adopting is free');
  OM.applyCutout(m, 0.25);
  C.check(m.alphaTest === 0.25, 'an explicit cutoff is honoured');
}

//--- 8. the user's override beats the heuristic ---------------------------------------------------
//The detector reads pixels, and pixels lie in both directions: a garbage 4th channel out of a TGA
//exporter looks like a mask, and a mask whose blades are finer than the sample grid looks like
//nothing. BOTH failures delete geometry silently, so there has to be a knob — and the knob has to
//be able to UNDO a decision, not only add to one, or it would appear dead on an already-imported
//asset. ObjectLibrary.alphaOf is the one definition; check-mip-coverage pins its parsing.
{
  //'cutout' forces the conversion on a texture the histogram would have rejected — the escape
  //hatch for a mask too fine to sample.
  const fine = { map: tex(0), alphaTest: 0, transparent: false, side: 0, userData: {} };
  C.check(OM.autoCutoutScene(fakeScene([fine]), null, { mode: 'auto', alphaTest: 0.5 }) === false,
          'auto leaves a texture that reads as opaque alone…');
  C.check(OM.autoCutoutScene(fakeScene([fine]), null, { mode: 'cutout', alphaTest: 0.5 }) === true,
          '…and "cutout" overrides that, because the sampler can miss a fine mask');
  C.check(fine.alphaTest === 0.5 && fine.side === 2, '…applying the same state as a detection would');

  //'blend' walks a detection BACK — this is the case that would otherwise be one-way.
  const glass = { map: tex(0.6), alphaTest: 0, transparent: true, side: 0, userData: {} };
  OM.autoCutoutScene(fakeScene([glass]));
  C.check(glass.alphaTest === 0.5, 'a gradient-ish map is auto-detected as a cutout…');
  OM.autoCutoutScene(fakeScene([glass]), null, { mode: 'blend', alphaTest: 0.5 });
  C.check(glass.alphaTest === 0 && glass.transparent === true,
          '…and switching the asset to "blend" undoes it — the setting is not one-way');
  C.check(glass.depthWrite === false,
          '…including depthWrite, which goes back OFF for a blended surface — the mirror image ' +
          'of the bug above, and just as wrong the other way round');

  //'opaque' is the junk-alpha-channel answer: no cut, and no blending either.
  const junk = { map: tex(0.6), alphaTest: 0, transparent: true, side: 0, userData: {} };
  OM.autoCutoutScene(fakeScene([junk]));
  OM.autoCutoutScene(fakeScene([junk]), null, { mode: 'opaque', alphaTest: 0.5 });
  C.check(junk.alphaTest === 0 && junk.transparent === false && junk.depthWrite === true,
          '"opaque" ignores the alpha channel entirely — and writes depth, being opaque');

  //An alphaTest the ASSET AUTHOR shipped is their decision and none of these modes touch it.
  const authored = { map: tex(0.6), alphaTest: 0.3, transparent: false, side: 0, userData: {} };
  OM.autoCutoutScene(fakeScene([authored]), null, { mode: 'blend', alphaTest: 0.5 });
  C.check(authored.alphaTest === 0.3, "an author's own alphaTest is never walked back");

  //But one WE set moves with the slider, or the cutoff would be write-once.
  const ours = { map: tex(0.6), alphaTest: 0, transparent: true, side: 0, userData: {} };
  OM.autoCutoutScene(fakeScene([ours]));
  OM.autoCutoutScene(fakeScene([ours]), null, { mode: 'auto', alphaTest: 0.2 });
  C.check(ours.alphaTest === 0.2, 'a cutoff WE chose follows the asset setting when it changes');
}

//--- 9. the EDGE: where the cut falls vs how it is resolved ---------------------------------------
//A cut is a binary test, so on a near-binary mask the silhouette aliases hard and crawls as the
//camera moves. The grass pack's albedos measure ~94% fully transparent with a 0.2-0.9% author
//fringe — exactly that case. `alphaEdge` hands the fringe to three's alpha-to-coverage, which
//spends the framebuffer's MSAA samples on it while the material stays in the OPAQUE pass, so it
//buys the edge WITHOUT the sort-order failure that makes `blend` unusable for foliage.
{
  const OL = ALand.runtime.ObjectLibrary;

  //Absent means coverage, and that is deliberate: every asset imported before this key existed is
  //exactly the kind that wants it, and there is no migration to run.
  C.check(OL.alphaOf({}).alphaEdge === 'coverage', 'no alphaEdge set → antialiased edges');
  C.check(OL.alphaOf({ alphaEdge: 'hard' }).alphaEdge === 'hard', "'hard' opts back out");
  C.check(OL.alphaOf({ alphaEdge: 'wobble' }).alphaEdge === 'coverage',
          'an unrecognised value falls back to the default rather than disabling the edge');

  //applyCutout carries it, and the three properties the depthWrite bug taught us to keep together
  //must survive alongside it — this is a FOURTH property, not a replacement for any of them.
  const leaf = { alphaTest: 0, transparent: true, depthWrite: false, side: 0, userData: {} };
  OM.applyCutout(leaf, 0.5);
  C.check(leaf.alphaToCoverage === true, 'applyCutout defaults to the antialiased edge');
  C.check(leaf.transparent === false && leaf.depthWrite === true && leaf.side === 2,
          'REGRESSION: …without disturbing transparent/depthWrite/side, which stay one decision');
  OM.applyCutout(leaf, 0.5, false);
  C.check(leaf.alphaToCoverage === false, '…and honours an explicit "hard"');

  //It goes back off with the cut. three only reads ALPHA_TO_COVERAGE under USE_ALPHATEST so a
  //stale flag is inert, but it would still enable SAMPLE_ALPHA_TO_COVERAGE on a blended material.
  OM.applyCutout(leaf, 0.5, true);
  OM.clearCutout(leaf, true);
  C.check(leaf.alphaToCoverage === false && leaf.alphaTest === 0,
          'clearCutout drops alphaToCoverage along with the cut');

  //THE SKIP GUARD. autoCutoutScene short-circuits a material that is already at this alphaTest —
  //so flipping ONLY the edge has to be part of "already this", or the control reads as dead.
  const blade = { map: tex(0.6), alphaTest: 0, transparent: true, side: 0, userData: {} };
  OM.autoCutoutScene(fakeScene([blade]), null, OL.alphaOf({ alphaMode: 'cutout', alphaTest: 0.5 }));
  C.check(blade.alphaToCoverage === true, 'a detected cutout gets the antialiased edge');
  C.check(OM.autoCutoutScene(fakeScene([blade]), null,
            OL.alphaOf({ alphaMode: 'cutout', alphaTest: 0.5, alphaEdge: 'hard' })) === true,
          'changing ONLY the edge is not skipped as a no-op…');
  C.check(blade.alphaToCoverage === false, '…and actually reaches the material');
}

//--- BLEND IN NAME ONLY (Fab/extractor trees mark their bark BLEND) ----------------------------
//Solid alpha on a loader-transparent material → opaque, so it leaves the unsorted transparent
//pass; Blend hands it back; an author's opacity < 1 is real translucency and is left alone.
{
  const OL = ALand.runtime.ObjectLibrary;
  const bark = { map: tex(0), alphaTest: 0, transparent: true, depthWrite: false, opacity: 1, side: 0, userData: {} };
  C.check(OM.autoCutoutScene(fakeScene([bark]), null, OL.alphaOf({})) === true &&
          bark.transparent === false && bark.depthWrite === true && bark.alphaTest === 0,
          'a BLEND material with solid alpha is drawn opaque, depth-writing, uncut');
  OM.autoCutoutScene(fakeScene([bark]), null, OL.alphaOf({ alphaMode: 'blend' }));
  C.check(bark.transparent === true && bark.depthWrite === false, 'Blend walks the auto-opaque back');
  const glass = { map: tex(0), alphaTest: 0, transparent: true, depthWrite: false, opacity: 0.4, side: 0, userData: {} };
  OM.autoCutoutScene(fakeScene([glass]), null, OL.alphaOf({}));
  C.check(glass.transparent === true, 'opacity < 1 stays blended');
  C.check(OM.alphaIsSolid({ opaque: 995, clear: 5, mid: 0, total: 1000 }) === true &&
          OM.alphaIsSolid({ opaque: 980, clear: 20, mid: 0, total: 1000 }) === false,
          'alphaIsSolid: under 1% non-opaque');
}

//--- LOD thresholds: one table, old defaults migrate, hand edits don't --------------------------
{
  const OL = ALand.runtime.ObjectLibrary;
  C.check(OL.lodScreenDefault(0) === 25 && OL.lodScreenDefault(2) === 4 && OL.lodScreenDefault(3) === 2,
          'lodScreenDefault: [25, 10, 4], then halving');
  const cfg = { customLods: [{ screen: 45 }, { screen: 18 }, { screen: 7 }, { screen: 4, _screenEdited: true }, { screen: 2 }] };
  C.check(OL.migrateLodScreens(cfg) === true, 'old-default thresholds migrate');
  C.check(cfg.customLods.map(e => e.screen).join(',') === '25,10,4,4,1',
          '…by rank, leaving a hand-edited level alone (got ' + cfg.customLods.map(e => e.screen).join(',') + ')');
  cfg.customLods[0].screen = 45;
  C.check(OL.migrateLodScreens(cfg) === false && cfg.customLods[0].screen === 45, 'migration runs once per config');
}

C.finish();
