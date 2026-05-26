//<a-land-terrain> primitive wraps the land-terrain component.
//Follows the A-Frame primitive + component idiom used in a-starry-sky.
AFRAME.registerPrimitive('a-land-terrain', AFRAME.utils.extendDeep({}, AFRAME.primitives.getMeshMixin(), {
  defaultComponents: {
    'land-terrain': {}
  },
  mappings: {
    src: 'land-terrain.src'
  }
}));
