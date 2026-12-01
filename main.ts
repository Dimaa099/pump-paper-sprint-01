// pump-paper-sprint-01 — Six-Hour Pump.fun Paper Trading Sprint.
//
// Entrypoint: the grader runs `node /bot/main.ts` on Node 22. The strategy
// lives in strategy.ts (a survival-first momentum trader built for net PnL:
// 0.05 SOL stakes, at most 5 positions / 0.25 SOL open, +25% take profit,
// -8% stop loss, trailing stop, fade exit and a 400-slot time stop, plus a
// probe sleeve that keeps the 20-mint round-trip bar on pace). The SDK shim
// is vendored beside it in vendor/makefun-bot.ts, a byte-identical copy of
// this competition kit's sdk/ts/makefun-bot.ts, so the entry runs with no
// install and no network, exactly as the competition requires.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
