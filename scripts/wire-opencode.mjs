import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const configPath = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
const pluginDir = '/home/user/foxhole-ctx/integrations/opencode-plugin';
const legacyFileEntry = '/home/user/foxhole-ctx/integrations/opencode-plugin/dist/index.js';

const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '{}';
const data = JSON.parse(raw);

const existingPlugins = Array.isArray(data.plugins) ? data.plugins : [];
const cleaned = existingPlugins.filter((item) => item !== legacyFileEntry);
const alreadyHasPlugin = cleaned.some(
  (item) => item === pluginDir || (item && typeof item === 'object' && item.package === pluginDir),
);
data.plugins = alreadyHasPlugin ? cleaned : [...cleaned, pluginDir];

const tmpPath = `${configPath}.tmp`;
fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
fs.renameSync(tmpPath, configPath);
process.stdout.write(`Updated ${configPath} with foxhole-ctx OpenCode plugin directory.\n`);
