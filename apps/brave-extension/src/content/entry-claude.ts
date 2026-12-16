import { ClaudeAdapter } from './claude.js';
import { registerAdapterRuntime } from './runtime.js';

registerAdapterRuntime(new ClaudeAdapter());
