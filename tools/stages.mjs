// Renders one still per pipeline stage for the How it works board (site/img/stage-*.webp). Usage: node stages.mjs ../site/shader.js out/
import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { create, globals } from 'webgpu';

const jsPath = process.argv[2];
const outDir = process.argv[3];
fs.mkdirSync(outDir, { recursive: true });
const script = fs.readFileSync(jsPath, 'utf8');
const partAB = script.split('// ====== PART C')[0];

Object.assign(globalThis, globals);
const gpu = create([]);
const adapter = await gpu.requestAdapter();
const device = await adapter.requestDevice();
device.addEventListener?.('uncapturederror', e => console.log('UNCAPTURED', e.error?.message));

const ctx0 = vm.createContext({ GPUBufferUsage: globals.GPUBufferUsage, GPUTextureUsage: globals.GPUTextureUsage, GPUShaderStage: globals.GPUShaderStage });
const { PRESETS, POST_SRC, DEFAULTS, createRenderer } = vm.runInContext(partAB + '\n({PRESETS, POST_SRC, DEFAULTS, createRenderer})', ctx0);

const W = 720, H = 405, format = 'rgba8unorm';
const R = createRenderer(device, format);
R.resize(W, H);
const e1 = await R.buildScene(PRESETS[0].src.trim());
if (e1) { console.log('scene error', e1); process.exit(1); }

const tex = device.createTexture({ size: [W, H], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
const bpr = Math.ceil(W * 4 / 256) * 256;
const rbuf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function png(rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

async function shot(name, postSrc, st, prm) {
  const err = await R.buildPost(postSrc);
  if (err) { console.log(name, 'post error', err); process.exit(1); }
  const d = new Float32Array(40);
  d.set([W, H, st.mouse[0], st.mouse[1], st.time, prm.blob ?? 0]);
  for (let i = 0; i < 8; i++) d.set([st.mouse[0] - st.lag * i * 20, st.mouse[1] - st.lag * i * 7, i === 0 ? st.presence : 0, i === 0 ? st.speed : 0], 8 + i * 4);
  device.pushErrorScope('validation');
  R.draw(tex.createView(), d, prm);
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: rbuf, bytesPerRow: bpr }, [W, H]);
  device.queue.submit([enc.finish()]);
  const ve = await device.popErrorScope(); if (ve) console.log('VALIDATION', ve.message);
  await rbuf.mapAsync(GPUMapMode.READ);
  const src = Buffer.from(rbuf.getMappedRange());
  const out = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) src.copy(out, y * W * 4, y * bpr, y * bpr + W * 4);
  rbuf.unmap();
  const file = `${outDir}/${name}.png`;
  fs.writeFileSync(file, png(out, W, H));
  console.log('wrote', file, fs.statSync(file).size, 'bytes');
}

const idle = { time: 40, mouse: [W / 2, H / 2], presence: 0, speed: 0, lag: 0 };
const lens = { time: 40, mouse: [470, 210], presence: 1, speed: 1.2, lag: 1.6 };
const prm = { ...DEFAULTS };

// each variant only differs in finish(): what the last pass chooses to show
const sceneOnly = `fn finish(uv: vec2f, fc: vec2f) -> vec3f { return 1. - exp(-sampleHdr(uv) * .95); }`;
const brightOnly = `fn finish(uv: vec2f, fc: vec2f) -> vec3f { return 1. - exp(-prefilter(sampleHdr(uv)) * 1.1); }`;
const glowOnly = `fn finish(uv: vec2f, fc: vec2f) -> vec3f { return 1. - exp(-sampleBloom(uv) * post.strength * 0.5); }`;

await shot('stage-scene', sceneOnly, idle, prm);
await shot('stage-blob', sceneOnly, lens, prm);
await shot('stage-bright', brightOnly, idle, prm);
await shot('stage-glow', glowOnly, idle, prm);
await shot('stage-final', POST_SRC.trim(), lens, prm);
process.exit(0);
