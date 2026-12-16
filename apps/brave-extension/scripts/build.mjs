import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const iconsDir = path.join(distDir, 'icons');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(iconsDir, { recursive: true });

await esbuild.build({
  entryPoints: {
    background: path.join(rootDir, 'src/background.ts'),
    popup: path.join(rootDir, 'src/popup/popup.ts'),
    'content-chatgpt': path.join(rootDir, 'src/content/entry-chatgpt.ts'),
    'content-claude': path.join(rootDir, 'src/content/entry-claude.ts'),
    'content-gemini': path.join(rootDir, 'src/content/entry-gemini.ts'),
  },
  outdir: distDir,
  bundle: true,
  format: 'esm',
  target: 'chrome120',
  platform: 'browser',
  sourcemap: false,
});

fs.copyFileSync(path.join(rootDir, 'manifest.json'), path.join(distDir, 'manifest.json'));
fs.copyFileSync(path.join(rootDir, 'src/popup/popup.html'), path.join(distDir, 'popup.html'));
fs.copyFileSync(path.join(rootDir, 'src/popup/popup.css'), path.join(distDir, 'popup.css'));

for (const size of [16, 48, 128]) {
  fs.writeFileSync(path.join(iconsDir, `icon${size}.png`), createSolidPng(size));
}

function createSolidPng(size) {
  const width = size;
  const height = size;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 4;
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      raw[idx] = border ? 46 : 22;
      raw[idx + 1] = border ? 160 : 101;
      raw[idx + 2] = border ? 67 : 52;
      raw[idx + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return c ^ 0xffffffff;
}
