//Small diagnostic companion to aframe-fps-counter-component. Reads a-land-
//specific state (visible patch count, cached height + splat tile counts) off
//the director and renders a fixed DOM overlay just below the fps-counter.
//
//Usage: load this script after the runtime, then add <a-entity aland-stats>
//to the scene. Optional attr `selector` overrides which a-land-terrain to
//read from when there are multiple in the same scene.
//
//Default refresh: 4x/sec (updating every frame is wasteful and makes the
//numbers harder to read).

(function(){
  if(typeof AFRAME === 'undefined'){
    console.warn('[a-land] aland-stats: AFRAME not loaded; skipping');
    return;
  }

  AFRAME.registerComponent('aland-stats', {
    schema: {
      selector: {type: 'string', default: 'a-land-terrain'},
      refreshHz: {type: 'number', default: 4}
    },

    init: function(){
      var el = document.createElement('div');
      el.id = 'aland-stats-panel';
      el.style.cssText = [
        'position: fixed',
        'top: 90px',                   //sit just under the fps-counter
        'right: 10px',
        'padding: 6px 10px',
        'background: rgba(0, 0, 0, 0.55)',
        'color: #cfe8ff',
        'font: 11px ui-monospace, Menlo, Consolas, monospace',
        'line-height: 1.45',
        'border-radius: 4px',
        'pointer-events: none',
        'z-index: 9999',
        'min-width: 140px'
      ].join(';');
      el.textContent = 'a-land: loading…';
      document.body.appendChild(el);
      this._panel = el;
      this._lastUpdate = 0;
    },

    tick: function(time){
      var period = 1000 / Math.max(1, this.data.refreshHz);
      if(time - this._lastUpdate < period) return;
      this._lastUpdate = time;

      var land = document.querySelector(this.data.selector);
      var comp = land && land.components && land.components['land-terrain'];
      var director = comp && comp.api && comp.api.getDirector && comp.api.getDirector();
      if(!director){
        this._panel.textContent = 'a-land: no director';
        return;
      }

      var patches = director.patches ? director.patches.length : 0;
      var heightTiles = (director.heightCache && director.heightCache.size()) || 0;
      var splatTiles  = (director.splatCache  && director.splatCache.size())  || 0;
      var heightQueue = (director.heightStreamer && director.heightStreamer.queue.length) || 0;
      var heightFlight = (director.heightStreamer && director.heightStreamer.activeFetches) || 0;

      //LOD breakdown of visible patches.
      var lodCounts = {};
      if(director.patches){
        for(var i = 0; i < director.patches.length; i++){
          var l = director.patches[i].lod;
          lodCounts[l] = (lodCounts[l] || 0) + 1;
        }
      }
      //Numeric sort: node lods can be negative (sub-tile nodes) and the
      //default lexicographic sort interleaves them.
      var lodStr = Object.keys(lodCounts).sort(function(a, b){ return a - b; }).map(function(k){
        return 'L' + k + ':' + lodCounts[k];
      }).join(' ') || '—';

      var inflightStr = (heightFlight || heightQueue)
        ? ' (' + heightFlight + ' in-flight, ' + heightQueue + ' queued)'
        : '';
      this._panel.innerHTML =
        '<b>a-land</b><br>' +
        'patches: ' + patches + ' (' + lodStr + ')<br>' +
        'height: ' + heightTiles + ' cached' + inflightStr + '<br>' +
        'splat: ' + splatTiles + ' cached' +
        //Object streaming (ObjectScene): LOD levels resident, their memory, downloads in flight,
        //and models still waiting for the camera to come within reach.
        (director._objectStream ? (function(o){
          return '<br>objects: ' + o.levelsLoaded + ' level(s) · ' + (o.bytes / 1048576).toFixed(0) + ' MB' +
                 (o.inflight ? ' · ' + o.inflight + ' loading' : '') + (o.deferred ? ' · ' + o.deferred + ' waiting' : '');
        })(director._objectStream.stats()) : '');
    },

    remove: function(){
      if(this._panel && this._panel.parentNode){
        this._panel.parentNode.removeChild(this._panel);
      }
      this._panel = null;
    }
  });
})();
