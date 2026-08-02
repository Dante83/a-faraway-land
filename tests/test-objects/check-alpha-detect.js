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

C.finish();
