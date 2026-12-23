//<a-land-terrain> primitive wraps the land-terrain component.
//Follows the A-Frame primitive + component idiom used in a-starry-sky.
AFRAME.registerPrimitive('a-land-terrain', AFRAME.utils.extendDeep({}, AFRAME.primitives.getMeshMixin(), {
  defaultComponents: {
    'land-terrain': {}
  },
  //Every schema property gets an attribute, or a hand-written page has no way to reach it
  //short of the full `land-terrain="..."` form — and a compiled build writing an attribute
  //that isn't mapped here fails SILENTLY, which is the worst way to lose a setting.
  mappings: {
    src: 'land-terrain.src',
    'min-lod': 'land-terrain.minLod',
    'lod-bands': 'land-terrain.lodBands',
    'dynamic-shadows': 'land-terrain.dynamicShadows',
    'dynamic-lights': 'land-terrain.dynamicLights',
    footprints: 'land-terrain.footprints',
    'footprint-hold': 'land-terrain.footprintHold',
    'patch-resolution': 'land-terrain.patchResolution',
    sun: 'land-terrain.sun',
    'detail-fade': 'land-terrain.detailFade',
    'repeat-fade': 'land-terrain.repeatFade',
    'pom-fade': 'land-terrain.pomFade',
    //⚠ THE WIND HAD NEVER BEEN MAPPED — not one of these, since the field landed. Per the note
    //above that is a SILENT failure: `<a-land-terrain wind-hour="6">` parsed fine, set nothing,
    //and opened on a two-in-the-afternoon breeze anyway. Only the `land-terrain="..."` long
    //form reached them.
    wind: 'land-terrain.wind',
    'wind-resolution': 'land-terrain.windResolution',
    'wind-hour': 'land-terrain.windHour',
    'wind-time-scale': 'land-terrain.windTimeScale',
    'wind-speed': 'land-terrain.windSpeed',
    'wind-gust': 'land-terrain.windGust',
    'wind-dir': 'land-terrain.windDir',
    'wind-style': 'land-terrain.windStyle',
    'wind-shadow-rate': 'land-terrain.windShadowRate',
    'wind-style-amp': 'land-terrain.windStyleAmp',
    'wind-variability': 'land-terrain.windVariability'
  }
}));
