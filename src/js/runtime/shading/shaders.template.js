//AUTO-GENERATED from src/glsl/terrain/{terrain.vert,terrain.frag} by
//src/python/create-shader.py. **Edit the .glsl sources, not this file.**
//
//Three.js auto-prepends: precision, in vec3 position, in vec3 normal, in
//vec2 uv, modelViewMatrix, projectionMatrix, etc. We declare our extra
//attributes (skirt) and uniforms in the GLSL sources.
//
//GLSL3 is mandatory because we use sampler2DArray for the per-material PBR
//DataArrayTextures. Three.js expands `#include <chunk>` directives inside
//ShaderMaterial during compile, so the GLSL can pull in standard fog /
//tonemapping / colorspace chunks like a MeshStandardMaterial would.

ALand.runtime = ALand.runtime || {};
ALand.runtime.shaders = ALand.runtime.shaders || {};

ALand.runtime.shaders.terrainVert = [
{vertex_glsl}
].join('\n');

ALand.runtime.shaders.terrainFrag = [
{fragment_glsl}
].join('\n');
