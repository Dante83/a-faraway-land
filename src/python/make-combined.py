import os, re, shutil, subprocess

#Builds the page bundle of a-land's RUNTIME: what a compiled world loads, as one file.
#
#  dist/a-land.v0.1.0.js         readable concatenation
#  dist/a-land.v0.1.0.min.js     the same, minified with terser (npm i -g terser)
#  dist/horizon-worker.js        the sun-shadow worker (minified when terser is present), with
#                                HorizonBake.js folded in. It must sit
#                                BESIDE the bundle: HorizonRuntime resolves './horizon-worker.js'
#                                against the bundle's own URL.
#  dist/vendor/rapier3d-compat.*  the physics engine, an ES module ObjectPhysics import()s from
#                                'vendor/' beside the bundle (and a build's third-party notices).
#  dist/vendor/basis_transcoder.* the KTX2 transcoder MaterialKTX2 loads from 'vendor/' beside the
#                                bundle when a world ships baked terrain textures.
#
#THE FILE LIST IS NOT KEPT HERE. It is the shipped runtime set that Compile Land already
#maintains (editor/src/compile.js: RUNTIME_JS in load order, RUNTIME_COPY for workers/vendor),
#and this script reads it from there, so the bundle cannot drift from a compiled world's own
#<script> list the way the hand-kept list that used to live in this file did (31 files against
#69). It deliberately leaves out the authoring stack (tools/, layers/, every *Bake/*Solve).
#
#Path-anchored: runs from anywhere. Without terser the readable bundle still builds.

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
JS_DIR = os.path.join(ROOT, 'src', 'js')
OUT_DIR = os.path.join(ROOT, 'dist')
NAME = 'a-land.v0.1.0'
COMPILE_JS = os.path.join(ROOT, 'editor', 'src', 'compile.js')

def list_from_compile(var):
    src = open(COMPILE_JS, encoding='utf-8').read()
    i = src.index('var ' + var + ' =')
    block = src[i:src.index('];', i)]
    #Line comments carry quoted names too; drop them before reading the quoted paths.
    block = re.sub(r'//[^\n]*', '', block)
    return re.findall(r"'([^']+\.(?:js|mjs|wasm|LICENSE|md))'", block)

def read(rel):
    with open(os.path.join(JS_DIR, rel), encoding='utf-8') as f:
        return f.read()

def main():
    scripts = list_from_compile('RUNTIME_JS')
    extras = list_from_compile('RUNTIME_COPY')
    os.makedirs(os.path.join(OUT_DIR, 'vendor'), exist_ok=True)

    combined = '\n;\n'.join(read(rel) for rel in scripts) + '\n'
    out = os.path.join(OUT_DIR, NAME + '.js')
    with open(out, 'w', encoding='utf-8') as w:
        w.write(combined)
    print('Combined %d files -> %s (%d KB)' % (len(scripts), out, len(combined) // 1024))

    #The worker: its importScripts line is replaced, in place, by HorizonBake's own text (the
    #line before it creates self.ALand, which HorizonBake attaches to).
    worker = read('runtime/terrain/horizon-worker.js')
    bake = read('runtime/terrain/HorizonBake.js')
    folded = re.sub(r"importScripts\('\./HorizonBake\.js'\);", lambda m: bake + '\n;', worker)
    assert folded != worker, 'horizon-worker.js no longer imports HorizonBake.js the way this expects'
    with open(os.path.join(OUT_DIR, 'horizon-worker.js'), 'w', encoding='utf-8') as w:
        w.write(folded)
    print('Wrote horizon-worker.js')

    for rel in extras:
        if rel.startswith('vendor/'):
            shutil.copyfile(os.path.join(JS_DIR, rel), os.path.join(OUT_DIR, rel))
    print('Copied vendor files: ' + ', '.join(r for r in extras if r.startswith('vendor/')))

    if shutil.which('terser') is None:
        print('terser not found (npm i -g terser) - skipped the minified bundles')
        return
    def terse(text):
        #Top-level names are NOT mangled (no --toplevel): the bundle is classic scripts that share
        #one global scope with the page, A-Frame and each other.
        r = subprocess.run(['terser', '--compress', '--mangle', '--comments', 'false'],
                           input=text.encode('utf-8'), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if r.returncode != 0:
            print('terser failed: ' + r.stderr.decode()[-400:])
            raise SystemExit(1)
        return r.stdout

    mini = terse(combined)
    with open(os.path.join(OUT_DIR, NAME + '.min.js'), 'wb') as w:
        w.write(mini)
    print('Minified %s.min.js (%d KB)' % (NAME, len(mini) // 1024))
    #The worker ships minified under its own name (the bundle asks for ./horizon-worker.js).
    wp = os.path.join(OUT_DIR, 'horizon-worker.js')
    with open(wp, encoding='utf-8') as f:
        worker_min = terse(f.read())
    with open(wp, 'wb') as w:
        w.write(worker_min)
    print('Minified horizon-worker.js')

if __name__ == '__main__':
    main()
