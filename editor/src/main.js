//Editor entry. Phase E.1 thin slice: click terrain → height bump → Save POSTs
//modified tiles to the Vite dev server's editor-api endpoint, which writes
//them back to disk under the project root.
//
//The editor dogfoods the runtime: A-Frame + a-land scripts are loaded straight
//from /src/js/ (dev mode, see index.html), and we reach into the running
//terrain via document.querySelector('a-land-terrain').components
//['land-terrain'].api.getDirector(). Future phases (E.2+) grow toolstrip /
//asset browser / node graph around this same surface.
//
//Mode toggle: A-Frame's look-controls + wasd-controls capture pointer events,
//so we can't simultaneously rotate the camera AND paint with the same click.
//Camera mode = controls active, clicks rotate. Paint mode = controls disabled,
//clicks brush. Press P or click the Mode button to flip.

const TILE_SAVE_PATH = 'examples/test-world/tiles/height';

const state = {
  director: null,        //ALand.runtime.director.TerrainDirector once ready
  cameraEl: null,        //A-Frame <a-camera> for control toggling
  paintMode: false,
  brush: {radius: 20, strength: 20}
};

const els = {
  btnMode: document.getElementById('btn-mode'),
  btnSave: document.getElementById('btn-save'),
  status: document.getElementById('status'),
  radius: document.getElementById('brush-radius'),
  radiusOut: document.getElementById('brush-radius-out'),
  strength: document.getElementById('brush-strength'),
  strengthOut: document.getElementById('brush-strength-out'),
  viewport: document.getElementById('viewport')
};

//---- brush sliders ----------------------------------------------------------
els.radius.addEventListener('input', () => {
  state.brush.radius = parseInt(els.radius.value, 10);
  els.radiusOut.textContent = String(state.brush.radius);
});
els.strength.addEventListener('input', () => {
  state.brush.strength = parseInt(els.strength.value, 10);
  els.strengthOut.textContent = (state.brush.strength >= 0 ? '+' : '') + state.brush.strength;
});

//---- wait for the runtime, hook director ------------------------------------
function waitForDirector() {
  const land = document.querySelector('a-land-terrain');
  const camera = document.querySelector('a-camera');
  if (!land || !camera) { setTimeout(waitForDirector, 50); return; }
  const comp = land.components && land.components['land-terrain'];
  if (!comp || !comp.api) { setTimeout(waitForDirector, 50); return; }
  state.director = comp.api.getDirector();
  state.cameraEl = camera;
  console.info('[a-land editor] director + camera ready');
}
waitForDirector();

//---- mode toggle -----------------------------------------------------------
function setPaintMode(on) {
  state.paintMode = !!on;
  els.btnMode.textContent = on ? 'Mode: Paint' : 'Mode: Camera';
  els.btnMode.classList.toggle('mode-paint', on);
  els.btnMode.classList.toggle('mode-camera', !on);
  els.viewport.classList.toggle('paint-mode', on);
  //Flip A-Frame controls so they don't fight pointer events when painting.
  if (state.cameraEl) {
    if (on) {
      state.cameraEl.removeAttribute('look-controls');
      state.cameraEl.removeAttribute('wasd-controls');
    } else {
      state.cameraEl.setAttribute('look-controls', 'reverseMouseDrag: true');
      state.cameraEl.setAttribute('wasd-controls', 'acceleration: 200');
    }
  }
}
els.btnMode.addEventListener('click', () => setPaintMode(!state.paintMode));
window.addEventListener('keydown', (e) => {
  //Ignore if user is typing in an input.
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.key === 'p' || e.key === 'P') setPaintMode(!state.paintMode);
});

//---- pointer → raycast → brush ---------------------------------------------
//Bind pointerdown on the viewport with capture: true so we get the event
//before A-Frame's canvas listeners (belt + braces — in Paint mode we also
//removed look-controls, so the canvas isn't listening anyway).
els.viewport.addEventListener('pointerdown', (e) => {
  if (!state.paintMode) return;          //let A-Frame controls have the event
  if (!state.director) return;
  if (e.button !== 0) return;            //left button only
  const canvas = els.viewport.querySelector('canvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const ndcX =  ((e.clientX - rect.left) / rect.width)  * 2 - 1;
  const ndcY = -((e.clientY - rect.top)  / rect.height) * 2 + 1;
  const hit = state.director.raycastTerrain(ndcX, ndcY);
  if (!hit) {
    console.warn('[a-land editor] click missed terrain');
    return;
  }
  const strength = e.shiftKey ? -state.brush.strength : state.brush.strength;
  const tilesTouched = state.director.applyHeightBrush({
    worldX: hit.worldX,
    worldZ: hit.worldZ,
    radius: state.brush.radius,
    strength
  });
  if (tilesTouched > 0) refreshStatus();
}, {capture: true});

function refreshStatus() {
  if (!state.director) { els.status.textContent = 'Loading…'; return; }
  const dirty = state.director.getModifiedHeightTileIds().length;
  if (dirty > 0) {
    els.status.textContent = `${dirty} tile(s) modified — unsaved`;
    els.status.classList.add('dirty');
    els.btnSave.disabled = false;
  } else {
    els.status.textContent = 'Ready';
    els.status.classList.remove('dirty');
    els.btnSave.disabled = true;
  }
}

//---- Save: POST each dirty tile to /editor-api/write-file -------------------
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(r.error);
    r.onload = () => {
      const s = r.result;                //"data:image/png;base64,..."
      const comma = s.indexOf(',');
      resolve(comma >= 0 ? s.slice(comma + 1) : s);
    };
    r.readAsDataURL(blob);
  });
}

els.btnSave.addEventListener('click', async () => {
  if (!state.director) return;
  const ids = state.director.getModifiedHeightTileIds();
  if (ids.length === 0) return;

  els.btnSave.disabled = true;
  els.status.textContent = `Saving ${ids.length} tile(s)…`;

  try {
    for (const id of ids) {
      const coords = state.director.getTileCoords(id);
      if (!coords) continue;
      const blob = await state.director.exportHeightTilePng(id);
      const base64 = await blobToBase64(blob);
      const targetPath = `${TILE_SAVE_PATH}/${coords.lod}/${coords.x}_${coords.y}.png`;
      const r = await fetch('/editor-api/write-file', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path: targetPath, base64})
      });
      if (!r.ok) throw new Error(`${targetPath}: HTTP ${r.status} ${await r.text()}`);
    }
    state.director.clearModifiedHeightTiles();
    refreshStatus();
    console.info(`[a-land editor] saved ${ids.length} tile(s)`);
  } catch (err) {
    console.error('[a-land editor] save failed:', err);
    els.status.textContent = `Save failed: ${err.message}`;
    els.status.classList.add('dirty');
    els.btnSave.disabled = false;
  }
});

console.info('[a-land editor] Phase E.1 loaded');
