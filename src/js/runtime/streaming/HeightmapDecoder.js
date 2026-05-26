//Decode a heightmap PNG URL into a single-channel typed array + THREE.DataTexture.
//Phase C handles 8-bit grayscale PNGs (one byte per pixel = height 0..255).
//Phase D adds PNG16 + RGB-packed-elevation (Terrarium) variants for real precision.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

ALand.runtime.streaming.decodeHeightmapPng = function(url){
  return new Promise(function(resolve, reject){
    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onerror = function(){ reject(new Error('a-land: failed to load ' + url)); };
    img.onload = function(){
      var canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      var imageData = ctx.getImageData(0, 0, img.width, img.height);
      var n = img.width * img.height;
      var single = new Uint8Array(n);
      for(var i = 0; i < n; i++){
        single[i] = imageData.data[i * 4]; //R channel only
      }
      var tex = new THREE.DataTexture(
        single, img.width, img.height,
        THREE.RedFormat, THREE.UnsignedByteType
      );
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      resolve({texture: tex, width: img.width, height: img.height, data: single});
    };
    img.src = url;
  });
};
