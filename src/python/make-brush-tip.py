#!/usr/bin/env python3
"""make-brush-tip — convert (or synthesize) terrain brush tips.

A brush tip is a single-channel weight field in [0,1]: 1 = full deposit at that
spot, 0 = no touch. The runtime (BrushTip.js) reads it back from a PNG with the
SAME 24-bit unpack the heightmaps use —

    V = R*65536 + G*256 + B ;  weight = V / 16777215

— which also yields the right value for an 8-bit grey image (R=G=B → V/16777215 ==
R/255). So this script can emit either depth and the editor decodes both with one
path:

  * 24-bit packed (default, "<name>.png")     — smooth gradients, no banding, the
    one the editor's tip map points at;
  * 8-bit grey  (--also-8bit, "<name>-8bit.png") — small/portable, for interop.

Usage:
  convert a source image into a tip pair:
      ./make-brush-tip.sh path/to/art.png --name cliff [--size 256] [--also-8bit]
  synthesize the built-in sample tips the editor references
  (splatter/cliff/crack/scatter), straight into editor/tips/:
      ./make-brush-tip.sh --generate

Outputs default to <repo>/editor/tips/ (where bridge.js B._tipUrls looks).
"""

import argparse
import os
import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
DEFAULT_OUT = os.path.join(REPO, 'editor', 'tips')   # where bridge.js B._tipUrls looks


def pack_24bit(weight):
    """[H,W] float in [0,1] → uint8 [H,W,3] RGB, the inverse of BrushTip's unpack."""
    w = np.clip(weight, 0.0, 1.0)
    V = np.rint(w * 16777215).astype(np.uint32)
    rgb = np.empty(w.shape + (3,), dtype=np.uint8)
    rgb[..., 0] = (V >> 16) & 255   # R = high byte
    rgb[..., 1] = (V >> 8) & 255    # G = mid byte
    rgb[..., 2] = V & 255           # B = low byte
    return rgb


def write_tip(weight, out_dir, name, also_8bit=False):
    os.makedirs(out_dir, exist_ok=True)
    p24 = os.path.join(out_dir, name + '.png')
    Image.fromarray(pack_24bit(weight), 'RGB').save(p24)
    print('wrote', p24, '(24-bit packed)')
    if also_8bit:
        p8 = os.path.join(out_dir, name + '-8bit.png')
        g = (np.clip(weight, 0.0, 1.0) * 255).round().astype(np.uint8)
        Image.fromarray(g, 'L').save(p8)
        print('wrote', p8, '(8-bit grey)')


def load_source(path, size):
    """Read any image → grayscale float [0,1], optionally resized to size×size."""
    img = Image.open(path).convert('L')
    if size:
        img = img.resize((size, size), Image.LANCZOS)
    return np.asarray(img, dtype=np.float32) / 255.0


# --- sample-tip synthesis ---------------------------------------------------
# Tasteful procedural stand-ins so the editor's imported-tip path is testable
# without external art. All are masked by a soft radial so they fade before the
# brush rim (the engine clips the square's corners to the inscribed circle).

def _coords(n):
    ax = np.linspace(-1.0, 1.0, n, dtype=np.float32)
    x, z = np.meshgrid(ax, ax)
    r = np.sqrt(x * x + z * z)
    return x, z, r


def _radial_mask(r, inner=0.7):
    # 1 inside `inner`, smoothstep to 0 at r=1.
    t = np.clip((1.0 - r) / (1.0 - inner), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def gen_cliff(n=256):
    # A directional ridge: strong band across the middle, soft shoulders — good
    # for laying a linear escarpment in a stroke.
    x, z, r = _coords(n)
    band = np.exp(-(z * 3.0) ** 2)              # gaussian ridge along x
    return band * _radial_mask(r, 0.55)


def gen_crack(n=256):
    # A thin jagged fracture through the centre.
    x, z, r = _coords(n)
    rng = np.random.default_rng(7)
    wobble = (rng.standard_normal(n).cumsum())
    wobble = (wobble - wobble.mean()) / (np.abs(wobble).max() + 1e-6) * 0.25
    line = np.exp(-((z - wobble[None, :]) * 14.0) ** 2)
    return line * _radial_mask(r, 0.5)


def gen_splatter(n=256, blobs=40, seed=3):
    # Clustered soft blobs — a stipple/spatter tip.
    x, z, r = _coords(n)
    rng = np.random.default_rng(seed)
    acc = np.zeros((n, n), dtype=np.float32)
    for _ in range(blobs):
        cx, cz = rng.uniform(-0.7, 0.7, 2)
        rad = rng.uniform(0.04, 0.13)
        amp = rng.uniform(0.4, 1.0)
        acc += amp * np.exp(-(((x - cx) ** 2 + (z - cz) ** 2) / (2 * rad * rad)))
    return np.clip(acc, 0.0, 1.0) * _radial_mask(r, 0.85)


SAMPLES = {
    'cliff': gen_cliff,
    'crack': gen_crack,
    'splatter': gen_splatter,
}


def main():
    ap = argparse.ArgumentParser(description='Convert or synthesize terrain brush tips.')
    ap.add_argument('source', nargs='?', help='source image to convert into a tip')
    ap.add_argument('--name', help='output base name (default: source stem)')
    ap.add_argument('--size', type=int, default=256, help='square resize (0 = keep source size)')
    ap.add_argument('--out-dir', default=DEFAULT_OUT, help='output directory')
    ap.add_argument('--also-8bit', action='store_true', help='also emit an 8-bit grey PNG')
    ap.add_argument('--generate', action='store_true', help='synthesize the built-in sample tips')
    args = ap.parse_args()

    if args.generate:
        n = args.size or 256
        for name, fn in SAMPLES.items():
            write_tip(fn(n), args.out_dir, name, args.also_8bit)
        return

    if not args.source:
        ap.error('give a source image, or use --generate')
    size = args.size if args.size else None
    weight = load_source(args.source, size)
    name = args.name or os.path.splitext(os.path.basename(args.source))[0]
    write_tip(weight, args.out_dir, name, args.also_8bit)


if __name__ == '__main__':
    main()
