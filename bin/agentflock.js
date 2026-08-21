#!/usr/bin/env node
// Thin shim: the real CLI is TypeScript compiled at publish (plan §3.8 --
// "no install-time build"), so this just imports the already-compiled
// entry point. Kept as a separate one-line file (rather than pointing
// `bin` directly at the compiled output) so the executable path a user
// actually runs (`agentflock`) never changes even if the internal dist
// layout does.
import '../dist/src/cli/main.js';
