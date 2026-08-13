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
    'patch-resolution': 'land-terrain.patchResolution',
    sun: 'land-terrain.sun',
    'detail-fade': 'land-terrain.detailFade',
    'repeat-fade': 'land-terrain.repeatFade',
    'pom-fade': 'land-terrain.pomFade'
  }
}));
