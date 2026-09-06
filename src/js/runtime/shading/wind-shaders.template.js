//AUTO-GENERATED from src/glsl/wind/wind.glsl by src/python/create-shader.py.
//**Edit the .glsl source, not this file.**
//
//wind.glsl is a LIBRARY, not a program — no main(), no attributes, no varyings. It is spliced
//into two very different places and has to compile in both:
//
//  * ObjectMaterial's vertex shader, through onBeforeCompile, where three's own prefix has
//    already run. It reads one texel of the bend field and bends a plant around it.
//  * WindBendField's fullscreen pass, a RawShaderMaterial that declares everything itself and
//    runs the 16-tap convolution once per texel.
//
//Both are `#version 300 es` — three has emitted that for every program since it went
//WebGL2-only in r163, and the `#define texture2D texture` compatibility macros are why stock
//material code still looks like GLSL1. That matters here because wind.glsl's EXACT integer
//hash is behind `#if __VERSION__ >= 300`, and it is the exact hash that keeps the shader in
//step with core/wind-field.js on the CPU.
//
//WIND_OCTAVES and WIND_TAPS are `#ifndef`-guarded in the source, so a consumer sets them by
//prepending a #define. They must match what WindField was created with; the array uniforms
//are sized by them.

ALand.runtime = ALand.runtime || {};
ALand.runtime.shaders = ALand.runtime.shaders || {};

ALand.runtime.shaders.windLib = [
{fragment_glsl}
].join('\n');
