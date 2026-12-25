//check-fields: the copies FieldAtlas.js keeps in other files are still copies.
//
//The shaders read their small fields out of two atlases (src/js/runtime/shading/FieldAtlas.js).
//terrain.vert and terrain.frag are generated from .glsl files, so they carry their own commented
//copy of the lookups; the sky lookup is three's textureCubeUV over another texture. This holds
//all of them to one text, and three's to the version the layout was taken from.
//
//Run: node tests/test-sampler-budget/check-fields.js
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

let pass = 0, fail = 0;
function ok(c, m){ if(c) pass++; else fail++; console.log((c ? '[ ok ] ' : '[FAIL] ') + m); }

globalThis.THREE = {Vector4: class {}, Vector2: class {}, Color: class {}};
globalThis.ALand = {runtime: {}, core: {}};
require(path.join(ROOT, 'src/js/runtime/shading/FieldAtlas.js'));
const FA = ALand.runtime.FieldAtlas;

const bare = s => s.replace(/\/\/.*$/gm, '').replace(/\s+/g, ' ').replace('precision highp sampler2DArray; ', '').trim();
const span = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b); return i < 0 || j < i ? null : src.slice(i, j); };

const frag = read('src/glsl/terrain/terrain.frag'), vert = read('src/glsl/terrain/terrain.vert');
[['terrain.frag', frag], ['terrain.vert', vert]].forEach(([name, src]) => {
  const s = span(src, '// @aland-fields-begin', '// @aland-fields-end');
  ok(s && bare(s) === bare(FA.GLSL), name + ' carries FieldAtlas.GLSL, word for word');
  ok(!/texture(Lod|Grad)?\s*\(\s*u_field[FH]\b/.test(src.replace(s || '', '')), name + ' never samples an atlas around the lookups');
});
const env = span(frag, '// @aland-env-begin', '// @aland-env-end');
ok(env && bare(env) === bare(FA.ENV_GLSL), 'terrain.frag carries FieldAtlas.ENV_GLSL, word for word');

//Every slot the shaders name exists, and every slot is named by something.
const js = ['ObjectMaterial.js', 'FieldAtlas.js'].map(f => read('src/js/runtime/shading/' + f)).join('\n');
const used = new Set((frag + vert + js).match(/\bF[FH]_[A-Z0-9_]+\b/g));
const declared = new Set((FA.GLSL.match(/#define (F[FH]_\w+)/g) || []).map(d => d.slice(8)));
ok(declared.size === FA.F.names.length + FA.H.names.length, declared.size + ' slots declared');
ok([...used].every(u => declared.has(u)), 'every slot the shaders name is declared');

//three's own CubeUV lookup, with the texture fetch and the names swapped, IS ours. If three moves
//its atlas about, this is what says so.
const threeFile = path.join(ROOT, 'tests/test-water-lbm/.cache/three.module.js');
if(fs.existsSync(threeFile)){
  const src = fs.readFileSync(threeFile, 'utf8');
  const m = /var cube_uv_reflection_fragment = "((?:[^"\\]|\\.)*)"/.exec(src);
  ok(!!m, "three's cube_uv_reflection_fragment found");
  const chunk = m ? JSON.parse('"' + m[1] + '"') : '';
  const body = (s, from) => { const i = s.indexOf(from); let d = 0, k = s.indexOf('{', i); const b = k;
    for(; k < s.length; k++){ if(s[k] === '{') d++; if(s[k] === '}' && --d === 0) break; } return i < 0 ? '' : s.slice(b, k + 1); };
  const tight = s => s.replace(/\/\/.*$/gm, '').replace(/#ifdef \w+\s+gl_FragColor.*?#endif/gs, '').replace(/\s+/g, '').replace(/[{}]/g, '');
  const theirs = tight(body(chunk, 'vec3 bilinearCubeUV')).replace(/#ifdeftexture2DGradEXTreturntexture2DGradEXT\(envMap,uv,vec2\(0\.0\),vec2\(0\.0\)\)\.rgb;#elsereturntexture2D\(envMap,uv\)\.rgb;#endif/, 'returnalandFieldH(FH_ENV,uv).rgb;');
  ok(theirs === tight(body(FA.ENV_GLSL, 'vec3 alandEnvBilinear')), "alandEnvBilinear is three's bilinearCubeUV");
  const cube = tight(body(chunk, 'vec4 textureCubeUV'))
    .replace(/bilinearCubeUV\(envMap,/g, 'alandEnvBilinear(')
    .replace('if(mipF==0.0)returnvec4(color0,1.0);elsevec3color1=alandEnvBilinear(sampleDir,mipInt+1.0);returnvec4(mix(color0,color1,mipF),1.0);',
             'if(mipF==0.0)returnvec4(color0,1.0);returnvec4(mix(color0,alandEnvBilinear(sampleDir,mipInt+1.0),mipF),1.0);');
  ok(cube === tight(body(FA.ENV_GLSL, 'vec4 alandEnvAt')), "alandEnvAt is three's textureCubeUV");
  //The chunk edits ObjectMaterial makes by text (_shareSamplers) must still find their text.
  [['texture2D( metalnessMap, vMetalnessMapUv )'], ['texture2D( aoMap, vAoMapUv )'], ['texture2D( roughnessMap, vRoughnessMapUv )'],
   ['texture2D( ltc_1, uv )'], ['texture2D( ltc_2, uv )'], ['textureCubeUV( envMap, ']].forEach(([t]) =>
    ok(src.indexOf(t) !== -1, "three still says '" + t + "'"));
} else console.log('[skip] three is not cached yet (run check-shader-compiles.mjs once)');

console.log((fail ? '✗' : '✓') + ' check-fields: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
