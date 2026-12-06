#!/usr/bin/env node
// Leeway Telegram announcer. Dry run by default (prints the exact post); --send posts.
//   node community/announce/announce.mjs 1.0.1 [--image file] [--burns] [--wait 30] [--send]
//   node community/announce/announce.mjs post <image|-> <caption-file> [--html] [--send]
// Token: env TELEGRAM_BOT_TOKEN (or BT). Chat: --chat, env TELEGRAM_CHAT, default @leewaymcp. See README.md.
import { main } from './lib.mjs';

process.exitCode = await main(process.argv.slice(2));
