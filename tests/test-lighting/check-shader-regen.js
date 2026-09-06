//check-shader-regen — shaders.js must actually be the current GLSL.
//
//WHY THIS EXISTS. src/glsl/terrain/*.{vert,frag} are the SOURCE; the browser never loads
//them. What it loads is src/js/runtime/shading/shaders.js, a generated file holding those
//same lines as JS string arrays, produced by src/python/create-shader.py. Regeneration is a
//MANUAL step — deliberately Dante's, not an agent's — which means the two can drift, and
//when they drift NOTHING says so. The editor keeps running, every test keeps passing, and
//the shader in the browser is simply an older program than the one in the repo. A GLSL fix
//can then look completely ineffective in a way that sends you hunting through the JS.
//
//So this check answers one question with one line of output: is shaders.js current?
//
//It compares non-empty, whitespace-stripped lines, because that is exactly what
//ConvertGLSLToStringArray preserves — it re-indents and drops nothing else. A mismatch here
//means "run create-shader.py", not "the shader is wrong".
//
//⚠ A FAILURE IS NOT A BROKEN BUILD. It is a pending regen. It fails loudly on purpose: a
//quiet version of this warning is what let stale shaders ship before.
//
//Run: node tests/test-lighting/check-shader-regen.js   (exit 0 = shaders.js is current)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let passed = 0, failed = 0;
function ok(cond, msg){
  console.log((cond ? '[ ok ] ' : '[FAIL] ') + msg);
  if(cond) passed++; else failed++;
}

//Two generated files now, from two manifest entries. Read both and search whichever one
//declares the array being asked for — a name missing from BOTH is the real failure, and it is
//the one that happens when a new .glsl is added to the yaml and nobody regenerates.
const js = ['src/js/runtime/shading/shaders.js', 'src/js/runtime/shading/wind-shaders.js']
  .map(f => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch(e){ return ''; } })
  .join('\n');

//Pull one `ALand.runtime.shaders.<name> = [ '…', '…' ];` array back into GLSL lines.
//Single-quoted with \\ and \' escapes — the exact encoding create-shader.py writes.
function generated(name){
  const m = new RegExp('ALand\\.runtime\\.shaders\\.' + name + '\\s*=\\s*\\[').exec(js);
  if(!m) return null;
  let i = js.indexOf('[', m.index + m[0].length - 1);
  let depth = 0, j = i;
  for(; j < js.length; j++){
    if(js[j] === '[') depth++;
    else if(js[j] === ']' && --depth === 0) break;
  }
  const lines = js.slice(i + 1, j).match(/'((?:\\.|[^'\\])*)'/g) || [];
  return lines.map(function(q){
    return q.slice(1, -1).replace(/\\\\/g, '\u0000').replace(/\\'/g, "'").replace(/\u0000/g, '\\');
  });
}

//The manifest's own pairing (src/python/shader-file-structure.yaml), transcribed. If a third
//shader is ever added there it must be added here too — which is itself worth noticing.
const PAIRS = [
  {name: 'terrainVert', glsl: 'src/glsl/terrain/terrain.vert'},
  {name: 'terrainFrag', glsl: 'src/glsl/terrain/terrain.frag'},
  //wind.glsl is a LIBRARY — no main(), spliced into ObjectMaterial's vertex shader and into
  //WindBendField's fullscreen pass. It has no vertex/fragment pair, so it rides the manifest's
  //`fragment` slot alone. It needs this check MORE than the terrain shaders do, not less: it
  //is the twin of core/wind-field.js, and if the two drift a plant bends one way on screen and
  //a different way in whatever the CPU is deciding, with nothing anywhere saying so.
  {name: 'windLib', glsl: 'src/glsl/wind/wind.glsl'}
];

for(const p of PAIRS){
  const gen = generated(p.name);
  if(!gen){ ok(false, 'shaders.js defines ALand.runtime.shaders.' + p.name); continue; }

  const src = fs.readFileSync(path.join(ROOT, p.glsl), 'utf8')
    .split('\n').map(s => s.trim()).filter(s => s !== '');
  const out = gen.map(s => s.trim()).filter(s => s !== '');

  let firstDiff = -1;
  for(let i = 0; i < Math.max(src.length, out.length); i++){
    if(src[i] !== out[i]){ firstDiff = i; break; }
  }

  ok(firstDiff === -1,
    p.glsl + ' → shaders.js:' + p.name + ' is CURRENT' +
    (firstDiff === -1 ? ' (' + src.length + ' lines)'
      : '\n         STALE — run src/python/create-shader.py. First divergence at source line ' +
        (firstDiff + 1) + ' of ' + src.length + ':' +
        '\n           .frag/.vert : ' + JSON.stringify(src[firstDiff] ?? '<end of file>') +
        '\n           shaders.js  : ' + JSON.stringify(out[firstDiff] ?? '<end of file>')));
}

console.log('');
console.log(failed ? failed + ' shader(s) NEED REGEN' : 'all generated shaders are current');
process.exit(failed ? 1 : 0);
