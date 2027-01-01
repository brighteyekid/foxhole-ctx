import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const configPath = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
const pluginDir = path.resolve(import.meta.dirname, '../integrations/opencode-plugin');
const legacyFileEntry = path.join(pluginDir, 'dist/index.js');

const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '{}';
const data = JSON.parse(raw);

const existingPlugins = Array.isArray(data.plugins) ? data.plugins : [];
const cleaned = existingPlugins.filter((item) => item !== legacyFileEntry);
const alreadyHasPlugin = cleaned.some(
  (item) => item === pluginDir || (item && typeof item === 'object' && item.package === pluginDir),
);
data.plugins = alreadyHasPlugin ? cleaned : [...cleaned, pluginDir];

const tmpPath = `${configPath}.tmp`;
// This file can hold provider API keys, so the replacement keeps its mode or defaults to owner-only.
const mode = fs.existsSync(configPath) ? fs.statSync(configPath).mode & 0o777 : 0o600;
fs.mkdirSync(path.dirname(configPath), { recursive: true });
fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
fs.renameSync(tmpPath, configPath);
process.stdout.write(`Updated ${configPath} with foxhole-ctx OpenCode plugin directory.\n`);
