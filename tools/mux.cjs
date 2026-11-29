// Builds the animated logo (site/logo-anim.webp, 76px, 62 frames) from logo-sheet.png. sharp cannot write animated WebP, so the chunks are muxed by hand. Usage: node mux.cjs [quality]
const sharp = require('sharp'), fs = require('fs');
const W = 76, N = 62, H = W, DELAY = 42, QUALITY = +process.argv[2] || 60;
const u24 = n => Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255]);
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const chunk = (tag, data) => Buffer.concat([Buffer.from(tag), u32(data.length), data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
(async () => {
  const raw = await sharp('logo-sheet.png').resize(76, 76 * 62, { kernel: 'lanczos3' }).removeAlpha().raw().toBuffer();   // RGB, no alpha: frames stay simple VP8
  const anmfs = [];
  let total = 0;
  for (let i = 0; i < N; i++) {
    const f = await sharp(raw.subarray(i * W * H * 3, (i + 1) * W * H * 3), { raw: { width: W, height: H, channels: 3 } })
      .webp({ quality: QUALITY, effort: 6 }).toBuffer();
    // find the 'VP8 ' bitstream chunk inside this single-frame file
    let off = 12, vp8 = null;
    while (off + 8 <= f.length) {
      const tag = f.toString('ascii', off, off + 4), size = f.readUInt32LE(off + 4);
      if (tag === 'VP8 ') { vp8 = f.subarray(off, off + 8 + size + (size % 2)); break; }
      off += 8 + size + (size % 2);
    }
    if (!vp8) throw new Error('no VP8 chunk in frame ' + i);
    total += vp8.length;
    const hdr = Buffer.concat([u24(0), u24(0), u24(W - 1), u24(H - 1), u24(DELAY), Buffer.from([0])]);   // x/2, y/2, w-1, h-1, ms, blend+dispose flags
    anmfs.push(chunk('ANMF', Buffer.concat([hdr, vp8])));
  }
  const vp8x = chunk('VP8X', Buffer.concat([Buffer.from([0x02, 0, 0, 0]), u24(W - 1), u24(H - 1)]));   // 0x02 = animation flag
  const anim = chunk('ANIM', Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from([0, 0])]));         // black bg, loop forever
  const body = Buffer.concat([Buffer.from('WEBP'), vp8x, anim, ...anmfs]);
  const out = Buffer.concat([Buffer.from('RIFF'), u32(body.length), body]);
  fs.writeFileSync('logo-anim.webp', out);
  const m = await sharp(out, { animated: true }).metadata();
  console.log('q' + QUALITY, out.length, 'bytes | pages', m.pages, 'pageHeight', m.pageHeight, 'loop', m.loop, 'delay0', m.delay && m.delay[0]);
})().catch(e => console.log('ERR', e.message));
