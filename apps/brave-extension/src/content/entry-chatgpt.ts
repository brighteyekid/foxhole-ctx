import { ChatGptAdapter } from './chatgpt.js';
import { registerAdapterRuntime } from './runtime.js';

registerAdapterRuntime(new ChatGptAdapter());
