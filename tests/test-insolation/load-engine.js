//load-engine.js — instantiate the vendored A-Starry-Sky state-engine WASM under Node.
//
//The glue (src/js/runtime/terrain/astro/state-engine.js) is a classic NON-modularized
//Emscripten build: its first act is `var Module = typeof Module !== 'undefined' ? Module : {}`.
//In a browser <script>/worker that `Module` is the global, so a pre-defined global wins.
//Under Node, a top-level `var` is module-scoped, so a pre-set global would be ignored.
//The clean fix: evaluate the glue inside a Function whose FIRST PARAMETER is named
//`Module`. When the glue's own `var Module = ... ? Module : {}` runs, `Module` already
//holds the object we passed (a parameter is defined before the var initializer reads it),
//so it keeps ours — letting us inject locateFile + onRuntimeInitialized cleanly.
const fs = require('fs');
const path = require('path');

const ASTRO_DIR = path.resolve(__dirname, '../../src/js/runtime/terrain/astro');

function loadStateEngine(){
  return new Promise(function(resolve, reject){
    const glueSrc = fs.readFileSync(path.join(ASTRO_DIR, 'state-engine.js'), 'utf8');
    const Module = {
      //Hand the engine the wasm bytes directly. Node 22 ships a global `fetch`, which
      //this older Emscripten glue prefers and then chokes on (it can't parse a bare
      //filesystem path as a URL). Pre-supplying wasmBinary skips all fetch/URL logic.
      wasmBinary: fs.readFileSync(path.join(ASTRO_DIR, 'state-engine.wasm')),
      //Resolve the .wasm next to the glue regardless of the harness' own cwd.
      locateFile: function(file){ return path.join(ASTRO_DIR, file); },
      onRuntimeInitialized: function(){ resolve(Module); },
      onAbort: function(what){ reject(new Error('state-engine aborted: ' + what)); }
    };
    try {
      //Emscripten's Node branch uses require/__dirname/process/Buffer; the rest
      //(TextDecoder, timers, etc.) come from the shared global that `new Function` sees.
      const run = new Function(
        'Module', 'require', '__dirname', 'process', 'Buffer', 'console',
        glueSrc
      );
      run(Module, require, ASTRO_DIR, process, Buffer, console);
    } catch(err){
      reject(err);
    }
  });
}

module.exports = { loadStateEngine, ASTRO_DIR };
