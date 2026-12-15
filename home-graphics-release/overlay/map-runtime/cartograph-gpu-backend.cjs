// Experimental raster adapter for a standalone copy of VF27 Cartograph.
const fs = require('node:fs');
const skia = require('skia-canvas');
const canvases = new Set();
let pixelsAllocated = 0;
function diagnostic(event) {
  if (process.env.MAP_GPU_DIAGNOSTIC) fs.appendFileSync(process.env.MAP_GPU_DIAGNOSTIC,
    JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
}

function assertHardwareEngine(engine) {
  if (engine?.renderer !== 'GPU' || engine.api !== 'Vulkan' || !engine.device
      || /swiftshader|llvmpipe|lavapipe|software|basic render/i.test(engine.device)) {
    throw new Error('Cartograph requires a hardware Vulkan surface');
  }
  return engine;
}

function createCanvas(width, height) {
  if (![width, height].every(v => Number.isSafeInteger(v) && v > 0 && v <= 4096)) {
    throw new Error('Cartograph GPU canvas dimensions exceed bounds');
  }
  if (canvases.size >= 32 || pixelsAllocated + width * height > 64 * 1024 * 1024) {
    throw new Error('Cartograph GPU canvas budget exceeded');
  }
  const canvas = new skia.Canvas(width, height);
  canvas.gpu = true;
  assertHardwareEngine(canvas.engine);
  canvases.add(canvas);
  pixelsAllocated += width * height;
  diagnostic({ op: 'canvas', width, height, count: canvases.size, engine: canvas.engine });
  if (process.env.MAP_GPU_DIAGNOSTIC) {
    const getContext = canvas.getContext.bind(canvas);
    const contexts = new WeakMap();
    canvas.getContext = kind => {
      const context = getContext(kind);
      if (!context || contexts.has(context)) return contexts.get(context) || context;
      const proxy = new Proxy(context, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== 'function') return value;
          return (...args) => {
            const trace = ['getImageData', 'putImageData', 'drawImage'].includes(key);
            if (trace) diagnostic({ op: key, stage: 'begin', width, height });
            const result = value.apply(target, args);
            if (trace) diagnostic({ op: key, stage: 'end', width, height });
            return result;
          };
        },
        set(target, key, value) { return Reflect.set(target, key, value, target); },
      });
      contexts.set(context, proxy);
      return proxy;
    };
  }
  return canvas;
}

function hardwareSnapshot() {
  const engines = [...canvases].map(canvas => assertHardwareEngine(canvas.engine));
  return { canvases: engines.length, pixelsAllocated, engine: engines[0] ?? null };
}

const GlobalFonts = {
  registerFromPath(file, family) {
    if (!fs.statSync(file).isFile()) throw new Error('Font file missing');
    const faces = skia.FontLibrary.use(family, file);
    if (!faces.length) throw new Error('Font registration failed');
    return faces;
  },
};

function loadImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 32 * 1024 * 1024) {
    throw new Error('Cartograph pin must be bounded local image bytes');
  }
  return skia.loadImage(bytes);
}

module.exports = { createCanvas, Path2D: skia.Path2D, loadImage, GlobalFonts,
  assertHardwareEngine, hardwareSnapshot, diagnostic };
