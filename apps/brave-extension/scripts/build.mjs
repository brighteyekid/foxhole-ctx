import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const assetsDir = path.resolve(rootDir, '../../assets');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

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
fs.writeFileSync(
  path.join(distDir, 'popup.css'),
  [path.join(assetsDir, 'theme.css'), path.join(rootDir, 'src/popup/popup.css')]
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n'),
);
fs.copyFileSync(path.join(assetsDir, 'logo.svg'), path.join(distDir, 'logo.svg'));
fs.cpSync(path.join(rootDir, 'icons'), path.join(distDir, 'icons'), { recursive: true });
