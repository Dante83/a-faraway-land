import glob, os, re, shutil, subprocess

#Builds the page bundle of a-land's RUNTIME: what a compiled world loads, as one file.
#
#  dist/a-land.v<VERSION>.js     readable concatenation
#  dist/a-land.v<VERSION>.min.js the same, minified with terser (npm i -g terser)
#  dist/a-land.master.js / .master.min.js  the same, under a stable name (overwritten)
#                                Older dist/a-land.v*.js / .v*.min.js are removed. The version
#                                lives in version.txt beside this script (just "0.1.0"):
#                                to release, edit it and rerun. The build also stamps it into
#                                ALand.VERSION, editor/package.json and the READMEs' script tags.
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
LIB_NAME = 'a-land'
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

def read_version():
    path = os.path.join(HERE, 'version.txt')
    try:
        with open(path, encoding='utf-8') as f:
            version = f.read().strip()
    except OSError:
        raise SystemExit('version.txt not found beside make-combined.py (' + path + ')')
    if version[:1] in ('v', 'V'):
        version = version[1:]
    if not re.match(r'^\d+\.\d+\.\d+$', version):
        raise SystemExit('version.txt must hold major.minor.patch, e.g. 1.3.0 (got %r)' % version)
    return version

def stamp_version(version):
    #Copies version.txt's number to the other places that name this release. The '0.1.0' in
    #map.json and in the soundscape manifest are FORMAT versions and are left alone.
    bundle_name = (r'(\ba-land\.v)\d+\.\d+\.\d+(?=(?:\.min)?\.js\b)', None)
    targets = [
        (os.path.join(JS_DIR, 'ALand.js'), (r"(\bVERSION: ')\d+\.\d+\.\d+(?=')", 1)),
        (os.path.join(ROOT, 'editor', 'package.json'), (r'(?m)^(  "version": ")\d+\.\d+\.\d+(?=")', 1)),
        (os.path.join(ROOT, 'README.md'), bundle_name),
    ]
    targets += [(p, bundle_name) for p in sorted(glob.glob(os.path.join(ROOT, 'docs', '*', 'README.md')))]
    for path, (pattern, expected) in targets:
        with open(path, encoding='utf-8', newline='') as f:
            old = f.read()
        new, n = re.subn(pattern, lambda m: m.group(1) + version, old)
        if expected is not None and n != expected:
            raise SystemExit('%s: expected %d version to stamp, found %d' % (path, expected, n))
        if new != old:
            with open(path, 'w', encoding='utf-8', newline='') as w:
                w.write(new)
            print('Stamped %s into %s' % (version, os.path.relpath(path, ROOT)))

def publish(out_dir, lib, version, readable, minified=None):
    #Writes lib.vX.js (+ .min.js when minified is given), overwrites lib.master.js (+ .min.js),
    #then deletes every OTHER version's lib.v*.js / .v*.min.js. Deletion runs only after the
    #writes succeed, so a failed build never leaves dist/ without a bundle.
    os.makedirs(out_dir, exist_ok=True)
    versioned = os.path.join(out_dir, '%s.v%s' % (lib, version))
    master = os.path.join(out_dir, lib + '.master')
    if isinstance(readable, str):
        readable = readable.encode('utf-8')
    outputs = [(versioned + '.js', readable), (master + '.js', readable)]
    if minified is not None:
        outputs += [(versioned + '.min.js', minified), (master + '.min.js', minified)]
    for path, data in outputs:
        with open(path, 'wb') as w:
            w.write(data)
        print('Wrote ' + path)
    current = {os.path.basename(versioned + '.js'), os.path.basename(versioned + '.min.js')}
    stale = re.compile(r'^%s\.v\d+\.\d+\.\d+(\.min)?\.js$' % re.escape(lib))
    for name in sorted(os.listdir(out_dir)):
        if stale.match(name) and name not in current:
            os.remove(os.path.join(out_dir, name))
            print('Removed old ' + name)

def main():
    version = read_version()
    stamp_version(version)
    scripts = list_from_compile('RUNTIME_JS')
    extras = list_from_compile('RUNTIME_COPY')
    os.makedirs(os.path.join(OUT_DIR, 'vendor'), exist_ok=True)

    combined = '\n;\n'.join(read(rel) for rel in scripts) + '\n'
    print('Combined %d files (%d KB)' % (len(scripts), len(combined) // 1024))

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

    has_terser = shutil.which('terser') is not None
    if not has_terser:
        print('terser not found (npm i -g terser) - skipped the minified bundles')
    def terse(text):
        #Top-level names are NOT mangled (no --toplevel): the bundle is classic scripts that share
        #one global scope with the page, A-Frame and each other.
        r = subprocess.run(['terser', '--compress', '--mangle', '--comments', 'false'],
                           input=text.encode('utf-8'), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if r.returncode != 0:
            print('terser failed: ' + r.stderr.decode()[-400:])
            raise SystemExit(1)
        return r.stdout

    publish(OUT_DIR, LIB_NAME, version, combined, terse(combined) if has_terser else None)

    if has_terser:
        #The worker ships minified under its own name (the bundle asks for ./horizon-worker.js).
        wp = os.path.join(OUT_DIR, 'horizon-worker.js')
        with open(wp, encoding='utf-8') as f:
            worker_min = terse(f.read())
        with open(wp, 'wb') as w:
            w.write(worker_min)
        print('Minified horizon-worker.js')

if __name__ == '__main__':
    main()
