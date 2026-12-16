import { GeminiAdapter } from './gemini.js';
import { registerAdapterRuntime } from './runtime.js';

registerAdapterRuntime(new GeminiAdapter());
