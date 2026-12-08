// Flushed-Bundle Second-Wave Pyramid — entrypoint for the pump.fun 6H
// paper bot sprint. The grader runs `node /bot/main.ts`: the hello
// handshake opens the run, then each batch of chain events for one slot
// is answered with the orders decided on that slot. All trading logic
// lives in strategy.ts; the vendored shim in vendor/makefun-bot.ts owns
// the wire protocol.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
