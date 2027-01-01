import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/app.ts')],
  outfile: path.join(distDir, 'app.js'),
  bundle: true,
  format: 'esm',
  target: 'chrome120',
  platform: 'browser',
});

fs.copyFileSync(path.join(rootDir, 'src/index.html'), path.join(distDir, 'index.html'));
const assetsDir = path.resolve(rootDir, '../../assets');
fs.copyFileSync(path.join(assetsDir, 'logo.svg'), path.join(distDir, 'logo.svg'));
fs.writeFileSync(
  path.join(distDir, 'styles.css'),
  [path.join(assetsDir, 'theme.css'), path.join(rootDir, 'src/styles.css')]
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n'),
);
