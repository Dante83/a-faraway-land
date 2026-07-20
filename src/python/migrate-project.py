#!/usr/bin/env python3
"""migrate-project — move a world out of the repo and give it a .aland project file.

Projects used to be directories inside the checkout (examples/<name>/), addressed by a
?project= query parameter. They are documents, not source, so they now live under their
own root — by default ~/Documents/webland/a-faraway-project/<name>/ — with a <name>.aland
manifest inside naming the sidecars around it.

This script does the one-time move. It is deliberately a COPY: the original stays exactly
where it is. Losing a world you spent weeks painting is not an acceptable cost for a
format change, and the whole point of the .aland file is that projects are yours.

Three things happen, and the second is the one that matters:

 1. The folder is copied verbatim, INCLUDING the gitignored tiles/ and materials/ that
    hold all the actual work.

 2. Material paths are rewritten from '../materials/X' to 'materials/X', and the
    referenced material folders are copied IN. Texture URLs are resolved by string
    concatenation against the map's directory (TerrainDirector/MaterialLibrary), so a
    '../' escapes the project — under the old layout it landed on the shared
    examples/materials/, and under the new one it would land on a sibling of the projects
    root, which is nothing at all. Self-contained is also simply correct: new-world.py
    has always written materials INSIDE the project, and a shared folder means deleting
    one world can break another.

 3. A <name>.aland manifest is written, seeded (optionally) with the settings that used to
    live in global localStorage keys and leaked between worlds.

Idempotent-ish: refuses an existing destination unless --force.

  ./migrate-project.sh --name test-world
  ./migrate-project.sh --name test-world --to /somewhere/else --force
"""
import argparse
import json
import os
import shutil
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))

MAGIC = 'A-LAND-PROJECT'
FORMAT_VERSION = 1

# Keys map.json uses for texture maps — every one is a candidate for a '../' escape.
TEXTURE_KEYS = ('albedo', 'normal', 'orm', 'height', 'emissive', 'ao', 'roughness', 'metalness')


def default_projects_root():
    env = os.environ.get('ALAND_PROJECTS_ROOT')
    if env:
        return os.path.abspath(os.path.expanduser(env))
    return os.path.expanduser('~/Documents/webland/a-faraway-project')


def rewrite_materials(map_json, src_dir, dst_dir):
    """Make every texture path project-relative, copying in whatever it points at.

    Returns (n_paths_rewritten, [folders copied])."""
    rewritten = 0
    copied = []
    for mat in map_json.get('materials', []) or []:
        for key in TEXTURE_KEYS:
            rel = mat.get(key)
            if not isinstance(rel, str) or not rel:
                continue
            if not rel.startswith('../'):
                continue  # already self-contained

            # Where it actually points today, and where it must live afterwards.
            abs_src = os.path.normpath(os.path.join(src_dir, rel))
            # Drop every leading '../' to get the in-project path: '../materials/X/a.png'
            # becomes 'materials/X/a.png'.
            stripped = rel
            while stripped.startswith('../'):
                stripped = stripped[3:]
            abs_dst = os.path.join(dst_dir, stripped)

            if not os.path.exists(abs_src):
                print('  WARNING: %s -> %s does not exist; rewriting the path anyway'
                      % (mat.get('name', '?'), rel))
            else:
                os.makedirs(os.path.dirname(abs_dst), exist_ok=True)
                if not os.path.exists(abs_dst):
                    shutil.copy2(abs_src, abs_dst)
                folder = os.path.dirname(stripped)
                if folder not in copied:
                    copied.append(folder)

            mat[key] = stripped
            rewritten += 1
    return rewritten, copied


def seed_settings(seed_path):
    """Optional: pull water/insolation settings out of a JSON blob the user exported
    from localStorage, so a migrated project keeps the sea level it was authored with.
    Without this they simply start empty (and the editor seeds them on first open from
    whatever is still in that browser's localStorage)."""
    if not seed_path:
        return {}
    with open(seed_path) as f:
        raw = json.load(f)
    out = {}
    for section, key in (('water', 'aland.water.settings'),
                         ('insolation', 'aland.insolation.settings')):
        val = raw.get(key, raw.get(section))
        if isinstance(val, str):
            try:
                val = json.loads(val)
            except ValueError:
                val = None
        if isinstance(val, dict) and val:
            out[section] = val
    return out


def write_manifest(dst_dir, name, map_json, settings):
    now = int(time.time() * 1000)
    # Key order IS the on-disk order, so the magic tag lands on line 2 where `head -2`
    # and a human both find it first.
    doc = {}
    doc['__aland__'] = MAGIC
    doc['formatVersion'] = FORMAT_VERSION
    doc['name'] = name
    doc['created'] = now
    doc['modified'] = now
    doc['app'] = {'schema': map_json.get('version'), 'editor': None}
    doc['world'] = {'map': 'map.json'}
    doc['sidecars'] = {
        'layers': 'layers.json',
        'assets': 'assets.json',
        'objects': 'objects.json',
        'sounds': 'sounds.json',
        'cookies': 'cookies.json',
    }
    doc['settings'] = settings
    doc['session'] = {}

    path = os.path.join(dst_dir, name + '.aland')
    with open(path, 'w') as f:
        json.dump(doc, f, indent=2)
        f.write('\n')
    return path


def main():
    ap = argparse.ArgumentParser(description='Copy a world out of the repo and give it a .aland project file.')
    ap.add_argument('--name', required=True, help='project name (the folder under examples/)')
    ap.add_argument('--from', dest='src', default=None,
                    help='source dir (default <repo>/examples/<name>)')
    ap.add_argument('--to', dest='dst', default=None,
                    help='destination dir (default <projects root>/<name>)')
    ap.add_argument('--projects-root', default=None,
                    help='projects root (default $ALAND_PROJECTS_ROOT or ~/Documents/webland/a-faraway-project)')
    ap.add_argument('--seed-settings', default=None,
                    help='JSON file of exported localStorage keys, to seed water/insolation settings')
    ap.add_argument('--force', action='store_true', help='overwrite an existing destination')
    args = ap.parse_args()

    name = args.name
    src_dir = args.src or os.path.join(REPO, 'examples', name)
    if not os.path.isabs(src_dir):
        src_dir = os.path.join(REPO, src_dir)
    root = os.path.abspath(os.path.expanduser(args.projects_root)) if args.projects_root else default_projects_root()
    dst_dir = args.dst or os.path.join(root, name)
    if not os.path.isabs(dst_dir):
        dst_dir = os.path.abspath(dst_dir)

    map_src = os.path.join(src_dir, 'map.json')
    if not os.path.exists(map_src):
        sys.exit('%s has no map.json — not a project' % src_dir)
    if os.path.exists(dst_dir) and not args.force:
        sys.exit('%s already exists — pass --force to overwrite' % dst_dir)
    if os.path.abspath(src_dir) == os.path.abspath(dst_dir):
        sys.exit('source and destination are the same directory')

    print('migrating %s' % name)
    print('  from  %s' % src_dir)
    print('  to    %s' % dst_dir)

    if os.path.exists(dst_dir) and args.force:
        shutil.rmtree(dst_dir)
    # copy2/copytree preserves mtimes, which list-projects sorts recents by.
    shutil.copytree(src_dir, dst_dir, symlinks=True)
    n_files = sum(len(f) for _, _, f in os.walk(dst_dir))
    print('  copied %d files (including gitignored tiles/ and materials/)' % n_files)

    with open(os.path.join(dst_dir, 'map.json')) as f:
        map_json = json.load(f)

    n_rewritten, copied = rewrite_materials(map_json, src_dir, dst_dir)
    if n_rewritten:
        print('  rewrote %d texture paths out of ../ and copied in: %s'
              % (n_rewritten, ', '.join(copied) or '(nothing found)'))
    else:
        print('  texture paths were already project-relative')

    # Strip runtime bookkeeping the editor leaked into map.json through whole-object
    # writes (materials pick up an empty "_sources" once their textures resolve).
    def strip(v):
        if isinstance(v, list):
            return [strip(x) for x in v]
        if isinstance(v, dict):
            return {k: strip(x) for k, x in v.items() if not k.startswith('_')}
        return v

    cleaned = strip(map_json)
    with open(os.path.join(dst_dir, 'map.json'), 'w') as f:
        json.dump(cleaned, f, indent=2)
        f.write('\n')

    settings = seed_settings(args.seed_settings)
    manifest = write_manifest(dst_dir, name, cleaned, settings)
    print('  wrote %s%s' % (os.path.basename(manifest),
                            ' (seeded %s settings)' % ', '.join(sorted(settings)) if settings else ''))

    remaining = [m.get(k) for m in cleaned.get('materials', []) or []
                 for k in TEXTURE_KEYS if isinstance(m.get(k), str) and m.get(k).startswith('../')]
    if remaining:
        sys.exit('  ERROR: %d texture paths still escape the project: %s' % (len(remaining), remaining))

    print('done — the original is untouched at %s' % src_dir)
    print('open it with:  /editor/?project=%s' % name)


if __name__ == '__main__':
    main()
