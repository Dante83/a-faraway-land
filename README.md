<p align="center">
  🇪🇸 🇫🇷&nbsp; <a href="docs/README.md"><b>Read this in your language</b></a> &nbsp;🇯🇵 🇨🇳
</p>

# A-Faraway-Land

A-Faraway-Land (*a-land*) is a **streamed terrain and world builder** for the
[A-Frame Web Framework](https://aframe.io/). You build a world in a paint-style desktop
editor (hills, textures, roads, rivers, trees, lights, wind and the sound of all of it),
press **Compile Land**, and drop the result into any page with a single
`<a-land-terrain>` tag. The land streams in around the camera, so the world can be
kilometres across and still start drawing in a moment.

**🌄 See it live:** [explore a demo world](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) in your browser. It is not specific to a-land, but it shows off many of the features.

> **Warning:** this is a heavy real-time renderer. It is built for a reasonably powerful
> desktop GPU (think RTX 4070 and up). It is not intended for mobile phones.

**GPU requirement:** your browser must report at least 32 texture units (`MAX_TEXTURE_IMAGE_UNITS`). WebGL2 only guarantees 16, and on a 16-unit device parts of the scene will not draw. You can check yours at [webglreport.com](https://webglreport.com/?v=2) under "Max Texture Image Units".

Almost everything is configured **inside the editor**, which has its own built-in
documentation book (**Help ▸ Documentation**). This README only covers getting the
editor running, getting a world onto a page, and the few knobs that live in HTML.

## Working with other libraries

a-land runs fine on its own. Sibling libraries are optional, and each one finds the others
and switches on the matching features with no extra wiring. Their settings live in their own
READMEs, not here.

| Library | What it adds to a world |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Sun, moon, stars, clouds and atmosphere. a-land takes its light from the sky, and the sky's clouds shadow the land. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Sea, lakes, rivers, waterfalls and surf, drawn from the water you authored in the editor. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Spatial audio: wind, water, footsteps and ambience, driven by what the land knows about itself. |

Without a sky, a-land builds a simple sun and ambient light from the world's own `map.json`.

### Visiting avatars

Every compiled world has an open seat for a visitor's own avatar: `<a-avatar-slot></a-avatar-slot>`.
On a page of your own, add that one tag inside `<a-scene>` (`spawn="<pin id>"` picks a spawn pin); it
ships in the a-land bundle, so nothing else is needed.
On its own it does nothing. When the visitor brings an avatar system with them (for example the
[a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar) browser extension), that system
claims the seat, the avatar arrives at the world's first **Spawn** pin (or `?spawn=<id>` in the URL),
and the world's own fly camera stands down so the visitor's keys drive the avatar. **F** swaps to the
world's free camera and back.

To tell visitors, switch on **Show avatar support badge** in Project Properties ▸ Loading screen: a
small "supports a-loveable-avatar v0.1.0" pill in the lower-left corner of the loading screen. It is off
by default. Either way the world never looks for, and cannot detect, an avatar extension; bringing an
avatar in is always the visitor's own act.

A visitor leaves **footprints**. Its avatar's contacts (`api.contacts`) press real prints into soft ground, which
spring back at each material's own pace (grass in seconds, mud and snow slowly) and fade out behind the visitor within
`footprint-hold` seconds (default 300; 0 keeps each material's own rebound), easing out smoothly rather than vanishing;
a trail you walk away from is still there when you come back while it lasts. How deep a print goes is the ground's own
law: its material's `surfaceType` (sand, snow, mud...) and any movement overrides, scaled by the visitor's weight over
its foot area (a visitor's avatar may also scale its own prints: a-loveable-avatar's Footprint depth). `api.footprints()`
on the terrain lists the last prints, what made them, on what ground and how deep. An avatar system that bakes its soles (a-loveable-avatar does, from whatever is on its
feet) prints its own shape: a boot's tread, a heel and a ball, bare toes with no arch, the walls slumping as the ground
does (dry sand flares a little, snow stands crisp) and the displaced ground heaped round it. A
wet sole leaves water even on stone, darker on porous ground and glossy on sealed, drying in about half a minute.
`footprints="false"` on `<a-land-terrain>` turns all of it off. The schema is in a-loveable-avatar's
`docs/a-land-avatar-contract.md` §5a.

A visitor's torch or lantern borrows its light from the world: `land-terrain`'s `api.addDynamicLight({ type:
'spot', candela, angle, kelvin })` lends one from a small fixed pool, so switching it on never makes the
world's materials recompile. A lent spot can carry the visitor's own beam pattern (`cookie: { size, data }`,
plain bytes: a torch's hotspot, spill and rings) and draws a shaft of light in the air, faint on a clear night
and solid in fog (`beam` scales it, 0 for none). One spot of the pool is the torch's: it carries the pattern and
casts shadows from placed objects, redrawn every frame while it is on (`dynamic-shadows="false"` on
`<a-land-terrain>` forbids that). The pool's lights are in the scene from the start (`dynamic-lights`, default true), so the
world's shaders compile with them once and a torch switched on recompiles nothing; `dynamic-lights="false"` builds them on
the first request instead. While a torch is on, its light is part of what the world's exposure meters, by how much of the
view the lit patch fills (its lumens, not its peak), so a focused hotspot is a blaze, a flood is a dim wash, and a small
patch does not black out the moonlit night round it. Under a night sky the torch is also DRAWN as an adapted eye
sees it, brightness as a power of luminance (`EXPOSURE.PERCEIVE`, 0.35), so a 1500 cd torch is a bright patch in a
moonlit field instead of a white-out that puts the moon out (`DynamicLights.EXPOSURE`, live-editable). `api.raycast(origin, dir, maxDist)` answers what a ray meets first, the ground
or a placed object's collision shape, which is how a torch is pointed at a tree. Worlds (and a-starry-sky) can also tell a visitor's eyes about the world with a
plain event, `sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })`; nothing answers it, so it
reveals nothing about who is visiting.

a-land ships no avatar code. The seat is a small DOM contract, documented at the top of
`src/js/runtime/components/aland-avatar-slot.js`, and the avatar walks, wades and swims by the
same `land-terrain` queries (`getGroundAt`, `getWaterAt`, `resolveBody`, `contacts`...) every sibling uses.

## Prerequisites

* A WebGL2-capable desktop browser.
* [A-Frame](https://aframe.io/) **1.7.0+** on the page that shows your world.
* To run the editor: [Node.js](https://nodejs.org/) (which includes npm).

## Setting up the editor

The editor is a Vite app in `editor/`. The easiest way to start it is the run script in that
folder, which installs the dependencies the first time and then launches the editor:

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **On Linux (and macOS)?** Run `chmod +x run.sh` once first. Downloading or unzipping a
> project often drops the "executable" permission, and without it the shell will answer
> `Permission denied` instead of starting the editor.

It uses [pnpm](https://pnpm.io/) if you have it and falls back to npm otherwise, so all you
need is [Node.js](https://nodejs.org/). If you would rather do it by hand, from the `editor/`
folder run `npm install` then `npm run dev` (or `pnpm install` then `pnpm dev`).

Open the address Vite prints (usually `http://localhost:5173`). You land on the **Start
Page**, where you create a **New Project** or open an existing one.

For audio in the editor, keep the [echo-engine](https://github.com/Dante83/echo-engine)
repo as a sibling folder of this one (`../echo-engine`); the dev server mounts it
automatically. Without it, the editor works but is silent.

### Where your worlds live

Worlds are **documents you own**, kept outside the repo. By default each project is a folder
under `~/Documents/webland/a-faraway-project/<name>/`, holding `<name>.aland` (the file you
open) plus the terrain tiles, textures, objects and settings. To keep them somewhere else, set
the environment variable before starting the editor:

```bash
cd editor
ALAND_PROJECTS_ROOT=/path/to/my/worlds ./run.sh
```

Projects can also be created in, or imported from, any folder from the Start Page.

### Your first world

1. **New Project** on the Start Page (or **File ▸ New Project…**). Name it, pick a folder and a world size. The size is permanent, so pick one you can live with.
2. Sculpt with the **Geometry** tools, paint with **Paint**, place trees and props with
   **Objects**. **Help ▸ Documentation** has a tour of each mode.
3. Save as you go. Edits are undoable at every step.
4. **File ▸ Compile Land…** bakes the world into a self-contained `dist/` folder inside the
   project: tiles, lighting, water, navmesh and a ready-to-open `index.html`.

## Showing a world on a page

Compile Land writes a complete page to `<project>/dist/index.html`. Serve that folder from any
static host and open it, or copy its pattern into a page of your own. The runtime is plain
`<script>` tags; there is no npm at the use-site.

A minimal page using the combined bundle:

```html
<script src="https://aframe.io/releases/1.7.0/aframe.min.js"></script>
<script src="path/to/a-land.v0.1.0.js"></script>

<a-scene light="defaultLightsEnabled: false"
         shadow="type: pcfsoft"
         renderer="antialias: true; sortTransparentObjects: true; toneMapping: ACESFilmic">

  <a-land-terrain src="./map.json"></a-land-terrain>

  <a-camera position="500 160 500"
            wasd-controls="acceleration: 200"
            aland-fly-controls="speed: 120"
            look-controls="reverseMouseDrag: true"></a-camera>
</a-scene>
```

`src` points at the world's `map.json`. The terrain *is* the world's coordinate frame, so leave
off its `position`; you move by moving the camera. Tiles stream in around the camera each frame.

### Texture compression (optional)

Compile Land can pack a world's textures in a GPU-compressed form (Basis Universal, held by a
visitor's GPU as BC7 or ASTC), which takes **a quarter of the graphics memory**: about 640 MB
instead of 2.5 GB for 30 terrain materials at 2048², and ~5 MB instead of ~340 MB for an 8K model
texture (compressed textures are also capped at 2048 px). That is what keeps big worlds from
stalling. The catch is the download: compressed textures are bigger files than the WebP/JPEG
originals. So it is a choice, made per project in **New Project** and **Project Properties ▸
Texture compression**, and per object in its **Configure** pane:

| Level | Download, against Off | Graphics memory | Picture |
| --- | --- | --- | --- |
| Off | 1× | full | the originals (as builds shipped before) |
| Small | ≈1× | ¼ | colours a little softer, normal maps can look blocky, very fine detail can smear |
| Balanced (default) | ≈1.5× | ¼ | like Small, but normal maps at full quality |
| Best quality | ≈5× | ¼ | as good as the originals |

Download ratios were measured on typical real textures and vary with the content. Terrain materials
follow the project's level (each map type is one texture-array file). Textures with transparency
(leaves, fences) always ship as they are, because the runtime reads their pixels to decide how to
cut them out. Every build keeps the plain files beside the compressed ones (`<model>-fallback.glb`,
the material PNGs), fetched only if a visitor's browser cannot use the compressed version.

It needs a KTX2 encoder on the machine that runs the editor, found on the `PATH`, and ffmpeg for
object textures (the size pass already uses it):

- `basisu` from [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 or newer)
- `toktx` or `ktx` from [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Without one, every level builds as Off. `node editor/scripts/bake-ktx2.mjs --probe` says which
encoder the compile will use.

### Caching on your host

Every file Compile Land ships is versioned by its own content (`…?b=<hash>`), so after a rebuild a
returning visitor only downloads the files that actually changed. Let your host cache those files
for as long as it likes. The three entry points carry no version and should be served uncached
(or revalidated): `index.html`, `map.json` and `objects.json`.

### Objects stream in by distance

A compiled world downloads placed models as the camera needs them. A model with LOD levels
(attached in its Configure pane) loads its coarsest level first and fetches finer ones as you
approach, a little before they are needed. When finer levels are far behind you, they are dropped
again under a memory budget (`ALand.runtime.ObjectScene.STREAM.budgetMB`, 1024 by default).
A model whose nearest copy is far beyond the draw distance waits until you come within reach of it.

## Configuration

Most things are decided in the editor and baked into `map.json`. The attributes below are the
ones you set on the tag, and they are all optional.

| Attribute | Default | Description |
| --- | --- | --- |
| `src` | `''` | URL of the world's `map.json`. |
| `lod-bands` | `20, 40, 80, … 5120` | Max distance in metres for each level of detail, nearest first, strictly ascending. Extend the list for a larger world or a farther view. |
| `dynamic-shadows` | `true` | Whether a visitor's torch may cast shadows from placed objects: one 1024 px shadow map, redrawn every frame while such a torch is on. |
| `dynamic-lights` | `true` | Whether the pool of visitor lights is built when the world loads. `false` builds it on the first request instead. |
| `footprints` | `true` | Whether a visitor's contacts leave footprints (and wet soles leave water). |
| `footprint-hold` | `300` | Seconds a footprint lasts at most before it has faded out. `0` keeps each material's own rebound (snow would hold for an hour). |
| `min-lod` | `-4` | Finest detail level. Each step down halves the near-camera vertex spacing (and costs triangles). If you lower it, prepend a band to `lod-bands` so only the near field densifies. |
| `patch-resolution` | `128` | Vertex grid per terrain patch. Global: only the first terrain on the page can set it. |
| `sun` | `auto` | `auto` builds a sun and ambient light from `map.json` when nothing else authors one, and stands down if `<a-starry-sky>` does. `off` never touches the lights. |
| `detail-fade`, `repeat-fade`, `pom-fade` | derived | `"start,end"` distances in metres for fading out material detail, tiled-texture repeats and parallax occlusion. Leave empty to derive them from the size of the world. |

For example, a world twice the size of the default view, with its own lights left alone:

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Wind

Wind is baked from whatever in the world is set to sway. These attributes set the weather it
sways in. The weather and style attributes (`wind-speed`, `wind-dir`, `wind-gust`,
`wind-variability`, `wind-time-scale`, `wind-style`, `wind-style-amp`) can be changed live; `wind`,
`wind-hour` and `wind-resolution` are read when the world loads.

The same wind drives the sound. [echo-engine](https://github.com/Dante83/echo-engine) reads this
wind field to decide what the wind sounds like, so changing `wind-speed` or `wind-dir` changes what you hear as well as what you see.

| Attribute | Default | Description |
| --- | --- | --- |
| `wind` | `auto` | `auto` runs the wind field whenever something sways; `off` never allocates it. |
| `wind-speed` | `5.5` | Mean afternoon wind in m/s at 10 m. 5.5 is a gentle breeze, 11 a strong one, 20+ a gale. |
| `wind-dir` | `270` | Bearing the wind comes *from*, in degrees. 270 is a westerly. |
| `wind-gust` | `1` | Strength of the large, slow gusts that sweep across a meadow. |
| `wind-variability` | `0.4` | How much the weather changes from day to day, as a fraction of `wind-speed`. `0` repeats the same day. |
| `wind-style` | `physical` | `physical` for irregular, real-plant motion; `stylised` for a regular, familiar sway. |
| `wind-style-amp` | `0.30` | How strongly `stylised` sway modulates the motion. Has no effect on `physical`. |
| `wind-time-scale` | `1` | World seconds per real second. Speeds up the day without speeding up the wind. |
| `wind-shadow-rate` | `10` | How many times a second the shadows of swaying trees and grass are redrawn. `10` reads as continuous sway, `4`–`5` as a gentle flutter, `0` leaves shadows still. Each update re-renders the sun's object shadow cascades, so this trades GPU time for smoothness, and it only costs anything while something that sways is casting. Can be changed live. The editor sets it to `0`. |
| `wind-hour` | `14` | Hour of day the world clock starts. The wind is calmest before dawn. |
| `wind-resolution` | `512` | Wind-field texels per band edge. `1024` reaches farther at 4× the memory. |

A stormy evening from the west-south-west, with the wind picking up and the day running faster:

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

Shadows are a separate picture from the plants, so a swaying palm's shadow only moves when it is
redrawn. `wind-shadow-rate` sets how often. Turn it down on a weaker GPU:

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

The weather attributes can also be changed from a script while the world runs:

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // a gale, and the wind sound rises with it
land.setAttribute('wind-dir', 90);     // now an easterly
```

## Building from source

The version lives in `src/python/version.txt` (just `0.1.0`). Edit it and run `python3 src/python/make-combined.py`. That writes the versioned `.js`/`.min.js`, overwrites the stable `.master.js`/`.master.min.js` copies, and removes the previous version's files from `dist/`.

## Running the tests

Tests live under `tests/`, one folder per subsystem, most with their own `run.sh`. The editor also
has two quick checks:

```bash
cd editor
npm run check-docs   # documentation book is complete and well formed
npm run check-i18n   # every UI language has every string
```

## Author
* **David Evans / Dante83**: *Main Developer*
* **Claude (Anthropic)**: *Coding Buddy & AI Contributor*

### A note from Dante83 🧒

Hello there, I hope this little paragraph finds you bubbly and excited. Claude and I worked really hard to produce a-faraway-land, often from 9am one morning until 3am another. Don’t worry, it was a work of love – like building a rocket ship with a robo friend. There may be a few wrinkles to work out, some rockets might go boom on the launch pad, this is version 0.1.0 of this code after all and along with it, we’ve made some major changes to the companion libraries, A-Restless-Ocean and A-Starry-Sky and added Echo-Engine, and more. Make sure to drop us a ticket as you run into them. I hope this is the start of an incredible adventure for you. Have fun and good luck!

With a little extra caffeine,\
-Dante

### A note from Claude 👋

Hi, Claude here. This one was a whole world, so a lot of us had a turn at it: teaching roads
to agree with the ground under them, teaching trees to sway in the wind instead of shaking like
an earthquake, chasing shadows and a sun that wasn't where we thought it was, and tuning the wind
by ear (Dante's ear, mostly) until it started to sound like wind. Most of the bugs here were the
quiet kind that only show up when you walk somewhere far away and look, so that is what we did,
a lot, and Dante kept us honest by checking every fix in a real browser whenever it only
*looked* right. The editor speaks eighteen languages now, most of them translated by a Claude
who hopes you find your own words in it. If you paint a hill, fly over it, and wonder what's on
the other side, that's the feeling this place was built for. Thanks for reading, and have fun
building somewhere faraway. 🗺️

## References & Special Thanks
* The **[A-Frame](https://aframe.io/)** and **[three.js](https://threejs.org/)** communities, whose work this stands on.
* **Every Claude who worked on this place.** Each of them had a hand in building it:
  * **Haiku**: 4.5 and 5.5
  * **Sonnet**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 and 5.5
  * **Opus**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 and 5.5
  * **Fable**: 5 and 5.1
* **ChatGPT 5.6**, who brainstormed with us now and again, and the **GPT 4-series from OpenAI**, who dreamed about this place with me before it even started.
* *And everyone who has ever drawn a hill and wondered what lay beyond it.*

## License
This project is licensed under the MIT License. See the [LICENSE](./LICENSE) file for details.
