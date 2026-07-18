//common.js — shared harness for the PathSolve Node checks. The solver is pure compute
//(callbacks + typed arrays), so it loads under a bare ALand namespace like the water
//checks; it needs core/curve (the THREE-free Catmull-Rom) loaded into the same namespace.
//Ground here is ANALYTIC (sampleHeight callbacks), not grids — the solver never sees a
//tile, so tests shape terrain with plain functions.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../src/js');

function loadALand(files){
  const ALand = {};
  (files || []).forEach(function(rel){
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    new Function('ALand', src)(ALand);
  });
  return ALand;
}

//The solver + its densifier.
function loadSolver(){
  return loadALand(['core/curve.js', 'runtime/terrain/PathSolve.js']).runtime.terrain.PathSolve;
}

//The layer fold (path-op supersede / removed / payload cache checks).
function loadLayers(){
  return loadALand([
    'runtime/layers/Operation.js',
    'runtime/layers/OpLog.js',
    'runtime/layers/LayerMask.js',
    'runtime/layers/Layer.js',
    'runtime/layers/ObjectCompositor.js'
  ]).runtime.layers;
}

//Mulberry32 — deterministic rng for kit-walk checks (same family the editor uses).
function mulberry32(seed){
  let s = seed >>> 0;
  return function(){
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

//--- analytic grounds ---------------------------------------------------------
const flat = (h) => () => (h || 10);
//Ramp along +z: grade = rise per metre (0.3 = 30%).
const ramp = (grade, base) => (x, z) => (base || 0) + grade * z;
//A gully crossing the z-axis at z0: depth-deep V, `width` metres across, cut into a plain.
function gully(z0, width, depth, base){
  return (x, z) => {
    const d = Math.abs(z - z0);
    return (base || 20) - (d < width / 2 ? depth * (1 - d / (width / 2)) : 0);
  };
}

function assert(cond, msg){
  if(cond){ console.log('  ok —', msg); return true; }
  console.error('  FAIL —', msg);
  process.exitCode = 1;
  return false;
}
function approx(a, b, eps){ return Math.abs(a - b) <= (eps == null ? 1e-4 : eps); }

module.exports = { loadALand, loadSolver, loadLayers, mulberry32, flat, ramp, gully, assert, approx };
