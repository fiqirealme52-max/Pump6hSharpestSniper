// Entry point for the replay harness: wire the strategy into the vendored
// agent-fun/replay/v2 shim, which owns the stdin/stdout protocol. The code
// is erasable TypeScript only, so Node runs it directly with no build step;
// stdout carries replies only, so nothing here prints.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
