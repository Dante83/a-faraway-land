#!/usr/bin/env python3
# Bake a small test world (heightmap pyramid + splatmap pyramid + procedural
# PBR materials) into examples/test-world/. Demonstrates the LOD pyramid +
# map.json conventions without needing the editor.
# Each LOD level is a SEPARATE single-resolution file per the streaming model.
#
# Run via ./bake-test-world.sh (sets up venv + deps). The noise sampler is
# vectorized over a full tile with numpy — a 4k world bakes in seconds.

import os, json, math, time
import numpy as np
from PIL import Image

WORLD_SIZE = 4096       # world units (XZ square)
TILE_SIZE = 256         # pixels per tile (= world units per LOD-0 tile)
MAX_LOD = 4             # LODs 0..MAX_LOD; 4096 = 256 * 2^4
VERTICAL_RANGE = 220    # max height in world units (deep enough to feel like a world, not a snowglobe)
SEED = 1337
NOISE_OCTAVES = 6
NOISE_BASE_FREQ = 2.0 / WORLD_SIZE   # 2 continental cycles across the world
# Bias terrain toward lowlands so we get more beach/valley area.
# n01 ** ELEVATION_GAMMA — gamma > 1 squashes mid, expands low.
ELEVATION_GAMMA = 1.4

MATERIAL_RESOLUTION = 64

#Simple colour PBR test materials. Albedo as flat RGB; normal as flat (128,128,255)
#world-up; ORM as flat (occlusion, roughness, metallic).
MATERIALS = [
    {'name': 'grass', 'albedo': ( 95, 145,  60), 'orm': (255, 220,   0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'dirt',  'albedo': (125,  95,  60), 'orm': (255, 200,   0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'rock',  'albedo': (115, 110, 105), 'orm': (240, 180,   0), 'tiling': 8.0, 'heightBlend': 0.3},
    {'name': 'sand',  'albedo': (220, 200, 140), 'orm': (255, 230,   0), 'tiling': 8.0, 'heightBlend': 0.3},
]

OUT_DIR = os.path.abspath(os.path.join(
    os.path.dirname(__file__), '..', '..', 'examples', 'test-world'
))


# ---- vectorized value-noise FBM ---------------------------------------------
# Mirrors the bit-twiddling hash from the original scalar implementation so the
# baked output for a given SEED is identical regardless of whether numpy is
# available; we just compute a whole tile at once instead of per pixel.

_U64 = np.uint64

def _hash_np(xi, yi, seed):
    A = _U64(73856093); B = _U64(19349663); C = _U64(83492791)
    M = _U64(1274126177); MASK32 = _U64(0xffffffff); SHIFT = _U64(13)
    n = (xi.astype(np.uint64) * A) ^ (yi.astype(np.uint64) * B) ^ (_U64(seed) * C)
    n = (n ^ (n >> SHIFT)) & MASK32
    return ((n * M) & MASK32).astype(np.float64) / 2147483648.0 - 1.0


def _value_noise_np(x, y, seed):
    x0 = np.floor(x).astype(np.int64)
    y0 = np.floor(y).astype(np.int64)
    fx = x - x0
    fy = y - y0
    a = _hash_np(x0,             y0,             seed)
    b = _hash_np(x0 + np.int64(1), y0,           seed)
    c = _hash_np(x0,             y0 + np.int64(1), seed)
    d = _hash_np(x0 + np.int64(1), y0 + np.int64(1), seed)
    sx = fx * fx * (3 - 2 * fx)
    sy = fy * fy * (3 - 2 * fy)
    return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy


def _fractal_noise_np(x, y):
    total = np.zeros_like(x)
    amp = 1.0
    freq = NOISE_BASE_FREQ
    norm = 0.0
    for o in range(NOISE_OCTAVES):
        total += amp * _value_noise_np(x * freq, y * freq, SEED + o * 17)
        norm += amp
        amp *= 0.5
        freq *= 2.0
    return total / norm


def sample_heights(world_x, world_z):
    """Sample a (H, W) grid of world coords → float heights in [0, 1]."""
    n = _fractal_noise_np(world_x, world_z)
    n01 = np.clip(n * 0.5 + 0.5, 0.0, 1.0)
    return n01 ** ELEVATION_GAMMA


def encode_height_rgb24(h01):
    """Pack [0,1] float heights into the 24-bit big-endian RGB layout that
    HeightmapDecoder.js expects: V = round(h * 16777215), R=hi, G=mid, B=lo.
    8-bit quantisation terraced the heightmap badly enough to band the
    lighting (the per-fragment macro normal is a height GRADIENT — it
    amplifies every step). Alpha stays unused: the canvas premultiply
    round-trip on decode corrupts non-color data stored in alpha."""
    v = np.clip(np.round(h01 * 16777215.0), 0, 16777215).astype(np.uint32)
    return np.stack([
        ((v >> 16) & 255).astype(np.uint8),
        ((v >> 8) & 255).astype(np.uint8),
        (v & 255).astype(np.uint8),
    ], axis=-1)


def _smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def material_weights(h_norm):
    """Vectorized splatmap weights (grass, dirt, rock, sand) summing to 1.0.
    Broader sand zone so beaches actually surface in valleys at the new scale."""
    grass = 1.0 - _smoothstep(0.20, 0.45, h_norm)
    rock  = _smoothstep(0.55, 0.80, h_norm)
    dirt  = np.maximum(0.0, 1.0 - grass - rock)
    beach_mask = h_norm < 0.18
    sand = np.where(beach_mask, (0.18 - h_norm) / 0.18, 0.0)
    grass = np.where(beach_mask, np.maximum(0.0, grass - sand), grass)
    total = grass + dirt + rock + sand
    # avoid 0/0 — replace with a uniform mix where weights vanish
    safe = total > 0
    total = np.where(safe, total, 1.0)
    return (
        np.where(safe, grass / total, 0.25),
        np.where(safe, dirt  / total, 0.25),
        np.where(safe, rock  / total, 0.25),
        np.where(safe, sand  / total, 0.25),
    )


# ---- tile bake --------------------------------------------------------------

def _tile_world_coords(lod, tile_x, tile_y):
    lod_world_size = TILE_SIZE * (1 << lod)
    # Edge-aligned: pixel 0 → tile left edge, pixel (TILE_SIZE-1) → tile right
    # edge. Adjacent tiles share their boundary sample so heights match across
    # seams.
    pixel_world_step = lod_world_size / (TILE_SIZE - 1)
    origin_world_x = tile_x * lod_world_size
    origin_world_z = tile_y * lod_world_size
    px = np.arange(TILE_SIZE, dtype=np.float64) * pixel_world_step
    wx = origin_world_x + px
    wz = origin_world_z + px
    return np.meshgrid(wx, wz)  # (H=TILE_SIZE, W=TILE_SIZE) — WZ row, WX col


def bake_tile(lod, tile_x, tile_y):
    WX, WZ = _tile_world_coords(lod, tile_x, tile_y)
    h_norm = sample_heights(WX, WZ)

    height_path = os.path.join(OUT_DIR, 'tiles', 'height', str(lod),
                               '{0}_{1}.png'.format(tile_x, tile_y))
    os.makedirs(os.path.dirname(height_path), exist_ok=True)
    Image.fromarray(encode_height_rgb24(h_norm), mode='RGB').save(height_path, 'PNG')

    r, g, b, a = material_weights(h_norm)
    rgba = np.stack([
        np.clip(np.round(r * 255), 0, 255).astype(np.uint8),
        np.clip(np.round(g * 255), 0, 255).astype(np.uint8),
        np.clip(np.round(b * 255), 0, 255).astype(np.uint8),
        np.clip(np.round(a * 255), 0, 255).astype(np.uint8),
    ], axis=-1)
    splat_path = os.path.join(OUT_DIR, 'tiles', 'splat', str(lod),
                              '{0}_{1}.png'.format(tile_x, tile_y))
    os.makedirs(os.path.dirname(splat_path), exist_ok=True)
    Image.fromarray(rgba, mode='RGBA').save(splat_path, 'PNG')

    # Second weight half (slots 4..7). The procedural test world only uses four materials,
    # so this is all-zero and those slots contribute nothing. The tiles still have to
    # EXIST: the director won't render a node until every half of its splat is cached (see
    # the `loaded` gate in TerrainDirector). Editor-authored worlds overwrite these.
    rgba2 = np.zeros_like(rgba)
    splat2_path = os.path.join(OUT_DIR, 'tiles', 'splat2', str(lod),
                               '{0}_{1}.png'.format(tile_x, tile_y))
    os.makedirs(os.path.dirname(splat2_path), exist_ok=True)
    Image.fromarray(rgba2, mode='RGBA').save(splat2_path, 'PNG')

    # Index halves: which material each weight slot refers to. material_weights() puts
    # grass/dirt/rock/sand in slots 0..3 everywhere, which is materials 0..3 — the same
    # mapping the old whole-world channelMap described, now stated per texel. Slots 4..7
    # are unused (255 = empty).
    idx = np.zeros_like(rgba)
    idx[:, :, 0] = 0; idx[:, :, 1] = 1; idx[:, :, 2] = 2; idx[:, :, 3] = 3
    idx2 = np.full_like(rgba, 255)
    for kind, arr in (('splat-idx', idx), ('splat-idx2', idx2)):
        p = os.path.join(OUT_DIR, 'tiles', kind, str(lod),
                         '{0}_{1}.png'.format(tile_x, tile_y))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        Image.fromarray(arr, mode='RGBA').save(p, 'PNG')


def bake_material(spec):
    name = spec['name']
    mat_dir = os.path.join(OUT_DIR, 'materials', name)
    os.makedirs(mat_dir, exist_ok=True)
    Image.new('RGB', (MATERIAL_RESOLUTION, MATERIAL_RESOLUTION), spec['albedo']).save(
        os.path.join(mat_dir, 'albedo.png'), 'PNG'
    )
    #Flat tangent-space normal map: (0.5, 0.5, 1) packed as RGB → (128, 128, 255).
    Image.new('RGB', (MATERIAL_RESOLUTION, MATERIAL_RESOLUTION), (128, 128, 255)).save(
        os.path.join(mat_dir, 'normal.png'), 'PNG'
    )
    Image.new('RGB', (MATERIAL_RESOLUTION, MATERIAL_RESOLUTION), spec['orm']).save(
        os.path.join(mat_dir, 'orm.png'), 'PNG'
    )
    #Flat mid-grey height (128 = no parallax displacement in the POM convention).
    #Real PBR sets supply real heightmaps; this exists so a from-scratch bake's
    #procedural materials still satisfy the MaterialLibrary's "every material
    #has a height layer" expectation without surprising the user with visible
    #pseudo-3D on what should be a flat test material.
    Image.new('L', (MATERIAL_RESOLUTION, MATERIAL_RESOLUTION), 128).save(
        os.path.join(mat_dir, 'height.png'), 'PNG'
    )
    return mat_dir


def main():
    print('Baking test world into {0}'.format(OUT_DIR))
    print('  size {0}x{0} world units, {1} LOD levels, vertical range [0, {2}]'.format(
        WORLD_SIZE, MAX_LOD + 1, VERTICAL_RANGE
    ))
    os.makedirs(OUT_DIR, exist_ok=True)

    t0 = time.time()
    height_tiles = 0
    splat_tiles = 0
    for lod in range(MAX_LOD + 1):
        lod_world_size = TILE_SIZE * (1 << lod)
        ntiles_x = max(1, math.ceil(WORLD_SIZE / lod_world_size))
        ntiles_z = max(1, math.ceil(WORLD_SIZE / lod_world_size))
        lod_t0 = time.time()
        for ty in range(ntiles_z):
            for tx in range(ntiles_x):
                bake_tile(lod, tx, ty)
                height_tiles += 1
                splat_tiles += 1
        print('  LOD {0}: {1}x{1} tiles in {2:.2f}s'.format(
            lod, ntiles_x, time.time() - lod_t0
        ))
    print('  totals: {0} height + {1} splat tiles in {2:.2f}s'.format(
        height_tiles, splat_tiles, time.time() - t0
    ))

    for spec in MATERIALS:
        d = bake_material(spec)
        print('  procedural material: {0} -> {1}'.format(spec['name'], os.path.relpath(d, OUT_DIR)))

    # Preserve any hand-edited materials + layers in an existing map.json.
    # This lets the bake be re-run idempotently without losing the user's
    # links to real PBR sets (which live outside the bake's control).
    map_path = os.path.join(OUT_DIR, 'map.json')
    existing_materials = None
    existing_layers = None
    if os.path.exists(map_path):
        try:
            with open(map_path) as f:
                existing = json.load(f)
            existing_materials = existing.get('materials')
            existing_layers = existing.get('layers')
        except Exception as e:
            print('  warning: could not parse existing map.json ({0}); will overwrite'.format(e))

    map_json = {
        'version': '0.1.0',
        'bounds': {'size': [WORLD_SIZE, WORLD_SIZE], 'verticalRange': [0, VERTICAL_RANGE]},
        'sources': {
            'height': {
                'type': 'heightmap-png',
                'url': 'tiles/height/{lod}/{x}_{y}.png',
                'tileSize': TILE_SIZE,
                'maxLod': MAX_LOD
            },
            'splat': {
                'type': 'splatmap-rgba',
                'url': 'tiles/splat/{lod}/{x}_{y}.png',
                'tileSize': TILE_SIZE,
                'maxLod': MAX_LOD
            },
            'splat2': {
                'type': 'splatmap-rgba',
                'url': 'tiles/splat2/{lod}/{x}_{y}.png',
                'tileSize': TILE_SIZE,
                'maxLod': MAX_LOD
            },
            # Which material each weight slot refers to, per texel — what lifts the old
            # eight-materials-per-WORLD ceiling to eight-per-texel.
            'splatIdx': {
                'type': 'splatmap-rgba',
                'url': 'tiles/splat-idx/{lod}/{x}_{y}.png',
                'tileSize': TILE_SIZE,
                'maxLod': MAX_LOD
            },
            'splatIdx2': {
                'type': 'splatmap-rgba',
                'url': 'tiles/splat-idx2/{lod}/{x}_{y}.png',
                'tileSize': TILE_SIZE,
                'maxLod': MAX_LOD
            }
        },
        'materials': existing_materials if existing_materials else [
            {
                'name': m['name'],
                'albedo': 'materials/{0}/albedo.png'.format(m['name']),
                'normal': 'materials/{0}/normal.png'.format(m['name']),
                'orm':    'materials/{0}/orm.png'.format(m['name']),
                'height': 'materials/{0}/height.png'.format(m['name']),
                'tiling': m['tiling'],
                'heightBlend': m['heightBlend']
            } for m in MATERIALS
        ],
        'layers': existing_layers if existing_layers else [
            {
                'source': 'splat',
                'channelMap': {'r': 'grass', 'g': 'dirt', 'b': 'rock', 'a': 'sand'}
            }
        ]
    }
    with open(map_path, 'w') as f:
        json.dump(map_json, f, indent=2)
    print('\nWrote map.json (bounds + sources updated; materials/layers {0})'.format(
        'preserved from previous map.json' if existing_materials else 'written from scratch'
    ))


if __name__ == '__main__':
    main()
