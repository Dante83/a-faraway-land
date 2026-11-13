# Client-side scripting, a DSL, and an MCP server

Design notes only. Nothing here was built.

## The recommendation in one paragraph

Make **TypeScript** the language people write, run it in a **QuickJS interpreter compiled to
WebAssembly inside a Web Worker**, and let scripts talk to the world only through a **command
buffer** that the main thread applies through `WorldAuthority`. Define every scriptable thing
(doors, vehicles, health, animations) once, in a **schema**, and generate the rest from it: the
TypeScript typings, the DSL's vocabulary, the editor's property panels, and the MCP tool list.
Build the DSL as a TypeScript builder API first and give it its own syntax only once the
vocabulary has settled.

---

## 1. What the scripting layer has to do

From the brief and from what the code already assumes:

* Drive vehicles, animations, states, doors and avatar health.
* Be written in an IDE, by people who are not engine programmers.
* Be controllable later by an MCP server, which means by a language model.
* Run **untrusted** code. A world is a web page other people visit, and the avatar slot's
  privacy note (`aland-avatar-slot.js`) shows this project takes that seriously. A script must
  not be able to read the page, the visitor's cookies, or another script's state, and must not
  be able to stall the frame.
* Fit a runtime that already has heavy main-thread work (the director, the instancer, A-Frame).

`src/js/core/world-authority.js` already states the intended shape: one mutation surface, with
"sandboxed scripts use this as their ONLY world I/O" listed as a later phase. Everything below
builds on that.

---

## 2. Which language

| Option | For | Against |
| --- | --- | --- |
| **TypeScript / JavaScript** | The language of the platform. The best IDE support there is, for free, through a `.d.ts` file. Language models write it more reliably than anything else, which matters for MCP. Types catch a wrong property name before the script runs. | Needs a sandbox; raw JS in the page is not one. |
| **Lua / Luau** | Small, fast, proven for exactly this job (Roblox). Easy to meter. | A second language for web authors. Weaker typing and tooling unless Luau's are ported. Still needs a WASM VM, so no saving on the runtime side. |
| **Compile-to-WASM** (AssemblyScript, Rust) | Fastest, strong isolation, easy to meter. | A compiler toolchain for every author. Slow edit-run loop. Wrong for doors and levers. |
| **A custom language only** | Can be made exactly as simple as the domain. | You own the parser, type checker, debugger, formatter and documentation forever, and no model has seen it before. |
| **LSL-style** (Second Life) | States and events as language features suit doors and vehicles well. Familiar to that community. | The language is dated; its good idea (states) can be borrowed without the rest. |

**TypeScript, with the state-and-event idea borrowed from LSL as a DSL layered on top.** The
deciding points are the IDE and the MCP goal: both are close to free with TypeScript and
expensive with anything else.

The command-buffer design in section 4 keeps the door open. Since scripts only ever emit
commands and receive events, a Lua or WASM guest could be added later against the same
interface without touching the engine.

---

## 3. Where the code runs

| Sandbox | Isolation | CPU limit | Memory limit | Notes |
| --- | --- | --- | --- | --- |
| Same thread, plain `eval` | None | None | None | Not an option for untrusted code. |
| Web Worker running the script natively | Thread isolation only. The script still has `fetch`, `importScripts`, `indexedDB`, timers. | Only by terminating the worker | None | Fast (JIT). Globals can be deleted but that is a deny-list, which is fragile. |
| SES / hardened JavaScript in a worker | Good: frozen intrinsics, compartments with explicit endowments | Only by terminating | None | Fast. Relies on the lockdown being complete. |
| **QuickJS in WASM, in a worker** | Strong: the guest has no ambient authority at all. It can only call the host functions it is given. | Yes: an interrupt handler runs every N instructions | Yes: a hard heap limit | Interpreted, roughly 20 to 50 times slower than JIT. Deterministic. Each script or group gets its own context. |
| Cross-origin iframe | Strong, enforced by the browser | By removing the iframe | None | Heavy per script; message passing only. |

**QuickJS in WASM, inside a worker.** The reasons:

* **Allow-list, not deny-list.** The guest starts with nothing and is handed the world API.
  There is nothing to forget to remove.
* **Budgets are enforceable.** A script that loops forever is interrupted and its handler is
  aborted; the world keeps running. A per-script memory cap stops a leak from taking the tab.
* **Speed is not the constraint.** Game logic for doors, health and vehicle state is a few
  hundred operations per tick. The heavy work (physics, animation blending, terrain queries)
  stays in the engine, behind API calls. If one script ever needs real throughput, that script
  can be offered a faster tier later.
* **Determinism.** One interpreter, the same on every machine. That matters the day scripts
  have to agree between two visitors.

Run all script contexts in one worker (or a small pool), off the main thread. A slow script then
delays its own commands, never a frame.

---

## 4. Architecture

```
  ┌───────────────── main thread ─────────────────┐      ┌────────── script worker ──────────┐
  │                                                │      │                                    │
  │  A-Frame / three / TerrainDirector / physics   │      │   QuickJS context per script       │
  │                 ▲                │             │      │    ┌──────────┐  ┌──────────┐      │
  │        apply    │                │ publish     │      │    │ door.ts  │  │ boat.ts  │ ...  │
  │                 │                ▼             │      │    └────┬─────┘  └────┬─────┘      │
  │         WorldAuthority      state snapshot ────┼─────►│   read-only world view              │
  │                 ▲            + events          │      │         │             │            │
  │   validate      │                              │      │         ▼             ▼            │
  │   + permission  └──────── command buffer ◄─────┼──────┤   commands (set, play, apply ...)  │
  │   + budget                                     │      │                                    │
  └────────────────────────────────────────────────┘      └────────────────────────────────────┘
```

The rules that make this work:

1. **Scripts never hold engine objects.** They hold entity ids and read a snapshot. No
   `Object3D`, no DOM, no A-Frame component. That is what makes the sandbox real, and it is also
   what keeps scripts working when the renderer underneath changes from WebGL to WebGPU.
2. **Reads are snapshots, writes are commands.** Each tick the main thread publishes the
   component values scripts have subscribed to, plus the events since last tick. Scripts answer
   with a list of commands. The main thread validates each one (does the entity exist, may this
   script touch it, is the value in range) and applies it through `WorldAuthority`.
3. **A fixed logic tick,** for example 20 or 30 Hz, independent of frame rate. The engine
   interpolates between ticks. Scripts say what should happen (`open over 1.2 s`), the engine
   does the per-frame part. This is what keeps script cost flat and makes replays and
   networking possible later.
4. **Queries are asynchronous or snapshotted.** A script asking for the ground height under a
   wheel either reads a value it subscribed to in advance (`wheel.ground`), or awaits a query
   answered next tick. Never a synchronous call across the worker boundary.
5. **Capabilities.** A script declares what it needs (`physics.applyForce`, `avatar.health`,
   `audio.play`), the world's author grants it, and commands outside the grant are dropped and
   logged. A visitor-supplied avatar script gets a much smaller grant than a world script.
6. **Budgets.** Per script per tick: instruction count, command count, memory. Exceeding one
   aborts that handler and raises a visible warning in the editor. Repeated offences pause the
   script.

Where it plugs into what exists: the query half of the API is `land-terrain`'s `api` object
(`getGroundAt`, `getWaterAt`, `resolveBody`, `getWindAt` and the rest), and the mutation half is
`WorldAuthority`. Both are already the single surfaces the comments say they should be. The new
work is the schema, the worker, and the entity/component store between them.

---

## 5. One schema, many outputs

This is the part that decides whether the system stays coherent.

Define each scriptable component once, as data:

```jsonc
// components/door.schema.json
{
  "name": "door",
  "doc": "A hinged or sliding door.",
  "properties": {
    "open":      { "type": "number", "unit": "ratio", "min": 0, "max": 1, "default": 0,
                   "doc": "0 closed, 1 fully open." },
    "locked":    { "type": "boolean", "default": false },
    "swingDeg":  { "type": "number", "unit": "deg", "min": 0, "max": 180, "default": 95 },
    "durationS": { "type": "number", "unit": "s", "min": 0.05, "default": 1.2 }
  },
  "events":   { "opened": {}, "closed": {}, "blocked": { "by": "entity" } },
  "commands": { "toggle": {}, "setOpen": { "value": "number", "over": "duration?" } }
}
```

From that one file, generate:

| Output | Used by |
| --- | --- |
| `aland.d.ts` typings | The IDE: completion, hover docs, type errors. |
| Runtime validators | The main thread, checking each command before applying it. |
| DSL vocabulary | The DSL's parser and checker know `door.open` is a ratio and `opened` is an event. |
| Editor property panels | The existing React UI builds its inspector from the same field list, units and ranges. |
| MCP tool definitions | Each command becomes a tool with a JSON Schema for its arguments; each component becomes a resource. |
| Save format and migrations | Defaults and versioning in one place. |
| Network replication (later) | Which properties replicate, and how they interpolate. |

`src/js/core/schema.js` already validates `map.json` this way, so the habit exists. Units in the
schema are worth the effort: they let the DSL accept `95deg` and `1.2s`, let the editor show the
right slider, and stop a model from passing degrees where radians are wanted.

Start with a small set of components and get them right: `transform`, `door`, `vehicle`,
`health`, `animator`, `trigger` (a volume that raises enter and leave events), `interactable`,
`sound`, `light`, and `stateMachine`.

---

## 6. The DSL

### What it should be

Three tiers, each a strict superset of the one before in power:

1. **Data.** Most doors need no code: set `swingDeg`, `durationS` and `locked` in the editor.
   The component's built-in behaviour does the rest.
2. **State machines.** Doors, lifts, vehicle modes, health and death, day-night behaviour: all
   are "a few states, some events, transitions between them". This is the DSL proper.
3. **TypeScript.** For whatever does not fit. Same API, same sandbox.

The DSL's job is tier 2. Its design rules:

* **States and events are syntax,** not library calls. This is the thing LSL got right.
* **Time is built in:** `after 3s`, `every 0.5s`, `over 1.2s`. No timers to manage, and no way
  to leak one, because leaving a state cancels everything that state started.
* **Units are literals:** `2m`, `95deg`, `1.2s`, `40%`, `12km/h`. Checked against the schema.
* **Declarative where possible.** `open -> 1 over 1.2s ease-out` says what happens; the engine
  does the per-frame work.
* **No general loops and no recursion** in the state-machine tier, so every handler finishes.
  That makes budgets trivially safe for tier 2 and makes the scripts easy for a model to verify.
* **It compiles to the same commands** TypeScript emits. There is one runtime, not two.

### What it could look like

A door:

```
behaviour Door on door

  state closed
    on interact by who
      if door.locked and not who.has("key")
        play sound "rattle"
      else
        go opening

  state opening
    enter
      door.open -> 1 over door.durationS ease-out
      play sound "creak"
    on door.opened   go open
    on door.blocked  go closing

  state open
    after 5s         go closing

  state closing
    enter
      door.open -> 0 over door.durationS ease-in
    on door.closed   go closed
    on door.blocked  go opening
```

Avatar health:

```
behaviour Vitals on health

  every 1s when avatar.zone is "swim" and avatar.submerged > 20s
    health.damage 5 as "drowning"

  on contact with speed > 6m/s
    health.damage (speed - 6m/s) * 8 as "fall"

  on health.changed when health.value <= 0
    go dead

  state dead
    enter
      play animation "collapse"
      disable input
    after 4s
      respawn at nearest spawn
      go default
```

A boat's helm:

```
behaviour Helm on vehicle

  state idle
    on seat.occupied by pilot   go driving

  state driving
    bind pilot.input.throttle -> vehicle.throttle
    bind pilot.input.steer    -> vehicle.rudder scaled 35deg
    every tick when vehicle.speed > 2m/s
      set sound "engine" pitch to remap(vehicle.speed, 0, 12m/s, 0.8, 1.6)
    on seat.vacated             go idle
```

`bind` is worth having as a primitive: it is a per-frame connection the engine evaluates, so
the script does not run every frame to copy an input to an output.

Note what the avatar example leans on: `avatar.zone`, `contact`, and the swim depth are already
produced by `NavmeshQueryCore` and `land-terrain`'s contact channel. The DSL is mostly a way of
naming things the engine already knows.

### How to build it

**Step 1: an embedded DSL in TypeScript.** No parser at all.

```ts
import { behaviour, s, deg } from 'aland';

export default behaviour('Door', { on: 'door' }, ({ door, state, sound }) => {
  state('closed', {
    interact: ({ who }) =>
      door.locked && !who.has('key') ? sound.play('rattle') : 'opening',
  });
  state('opening', {
    enter: () => { door.open.to(1, { over: door.durationS, ease: 'out' }); sound.play('creak'); },
    'door.opened': 'open',
    'door.blocked': 'closing',
  });
  state('open',    { after: [s(5), 'closing'] });
  state('closing', {
    enter: () => door.open.to(0, { over: door.durationS, ease: 'in' }),
    'door.closed': 'closed',
    'door.blocked': 'opening',
  });
});
```

This costs a few hundred lines of library code, gets full IDE support immediately through the
generated typings, and lets the vocabulary change cheaply while it is being discovered. The
builder produces a plain data structure (states, transitions, actions): that structure is the
intermediate representation everything else targets.

**Step 2: the intermediate representation is the contract.** A JSON statechart: states, events,
guards, actions, timers, bindings. The runtime executes this, not source text. The editor can
draw it as a graph and edit it visually. The MCP server can produce it directly. Look at the
SCXML and XState models before inventing one; hierarchical and parallel states are worth having
from the start, because "driving" and "engine running" are independent.

**Step 3: the external syntax,** once the vocabulary has stopped moving. It is a second front
end producing the same IR.

* Grammar and parser: **Langium** if you want a language server generated from the grammar
  (completion, go-to-definition, validation, all in a worker, and it plugs into Monaco). Or
  **Lezer** with CodeMirror 6 for a lighter editor with incremental parsing. Or **Ohm** or
  **Peggy** for the smallest possible start, with tooling written by hand later.
* Type checking: names and units are checked against the schema from section 5. Since the
  language has no user-defined types, this is a table lookup, not a type system.
* Errors must point at source lines and say what would be valid: "`door.opne` is not a property
  of door. Did you mean `open`?" The schema makes that cheap.
* Round-tripping: if the visual statechart editor and the text both edit the same IR, decide
  early which one owns formatting and comments.

**Step 4: the IDE.** Monaco in the editor app, with `aland.d.ts` loaded for TypeScript and the
language server for the DSL. Because the editor is already a Vite and React application, both
are ordinary dependencies. Add a live inspector: the current state of each running behaviour,
its recent events, and its budget use. That inspector is the debugger most authors will need.

### What to avoid

* **Do not make the DSL Turing-complete by accident.** Every "just add a loop" request is a
  reason to drop to TypeScript, not to grow the DSL.
* **Do not let scripts run per frame by default.** Offer `bind`, tweens and `every`, and make
  `every tick` the explicit, budgeted exception.
* **Do not expose three or A-Frame objects,** however convenient. The day one leaks, the
  sandbox is gone and so is the freedom to change the renderer.
* **Do not design the syntax first.** The vocabulary (components, events, units) is the hard
  part and the part that lasts.

---

## 7. The MCP server

With the schema and the command buffer in place, an MCP server is a thin adapter.

* **Tools** are the schema's commands (`door.setOpen`, `entity.create`, `behaviour.attach`),
  plus the editor's authoring operations (place object, paint region, run bake). Their JSON
  Schemas are generated, with the units and ranges in the descriptions.
* **Resources** are world state: the entity list, a component's values, the terrain queries
  (`getGroundAt`, `getWaterAt`), the list of spawn points, the behaviour source files.
* **Prompts** can carry the DSL reference and worked examples, generated from the same schema
  so they never go stale.

Where it runs: the editor's dev server (`editor/vite.config.js` already serves project files and
workers) is the natural host. It holds a WebSocket to the open editor page, forwards tool calls
as commands into the same queue scripts use, and returns the validated result. That means a
model's actions pass through the same validation, permissions and undo history as a person's.

Three points specific to models:

* **Give every mutating tool a dry-run mode** that returns what would change. Models use it, and
  it makes review possible.
* **Route edits through the existing undo history** (`core/history.js`, the op log) so a session
  of model edits is one undoable group.
* **Have the model write the IR or the DSL, not raw TypeScript,** for behaviours. A statechart
  can be validated completely before it runs; arbitrary code cannot.

---

## 8. A build order

1. The entity and component store, and the schema format, for three components (`transform`,
   `door`, `trigger`). Generate typings and validators from it.
2. The worker with QuickJS, the snapshot and command protocol, and budgets. One TypeScript
   script opening one door.
3. The statechart IR, its runtime, and the TypeScript builder.
4. The remaining components: `vehicle`, `health`, `animator`, `interactable`, `sound`.
5. The editor side: Monaco, the live inspector, property panels generated from the schema.
6. The MCP server over the same command queue.
7. The external DSL syntax and its language server.
8. Only then, if it is wanted: replication between visitors. The fixed tick, the command
   buffer and the deterministic interpreter are the groundwork for it.

## 9. Open questions to settle early

* **Who is the authority** when two visitors share a world? If scripts ever need to agree, the
  choice between "one visitor's browser runs the scripts" and "a server does" shapes the
  protocol. The architecture above supports either, but only if scripts stay deterministic,
  which means no `Math.random` or `Date.now` in the guest: give it a seeded random and the tick
  clock instead.
* **Persistence.** Does a door stay open when the visitor reloads? Per-visitor storage is a
  capability to grant deliberately, with a size limit.
* **Avatar scripts from visitors.** The avatar slot lets a visitor bring their own avatar
  system. If that system can also bring scripts, they need a narrower grant than world scripts
  and must not be able to read other avatars' state.
* **Code style of the runtime.** The engine is ES5 with a global namespace and no module
  system. The scripting layer will want modules and generated typings, so it is a natural place
  to introduce a build step without touching the rest.
