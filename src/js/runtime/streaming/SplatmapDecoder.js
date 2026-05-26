//Decode an RGBA splatmap PNG into a THREE.Texture. Unlike the heightmap
//decoder (which collapses to a single channel), this preserves all 4 channels
//— each is a per-layer weight 0..255 (renormalised in shader to sum to 1).
//
//IMPORTANT: must NOT round-trip through a <canvas>. The canvas spec stores
//pixels in premultiplied-alpha form, so any source pixel with alpha=0 loses
//its RGB irrecoverably on the (drawImage → getImageData) round-trip. Our
//splatmaps routinely have alpha=0 (the alpha channel is layer-A weight, often
//zero across most of the map). We use createImageBitmap with
//premultiplyAlpha: 'none' to keep the raw bytes intact, and upload the
//ImageBitmap directly to WebGL with the unpack-premultiply flag off
//(texture.premultiplyAlpha defaults to false in three.js).
ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

ALand.runtime.streaming.decodeSplatmapPng = function(url){
  return fetch(url).then(function(r){
    if(!r.ok) throw new Error('a-land: failed to load ' + url + ' (HTTP ' + r.status + ')');
    return r.blob();
  }).then(function(blob){
    return createImageBitmap(blob, {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none'
    });
  }).then(function(bitmap){
    var tex = new THREE.Texture(bitmap);
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.UnsignedByteType;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.premultiplyAlpha = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return {texture: tex, width: bitmap.width, height: bitmap.height, data: null};
  });
};
