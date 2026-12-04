#!/usr/bin/env node
// Run the retention job once (the service already runs it every hour): roll finished days into daily aggregates,
// delete raw events older than 90 days, erase full ticket IPs older than 14 days, and the rest of docs/OPS.md#retention;
// deleted values are overwritten (secure_delete) and the WAL is checkpointed and truncated at the end.
//   OPS_DATA_DIR=/var/lib/leeway-ops node ops/scripts/retention.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../lib/db.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.OPS_DATA_DIR || path.resolve(HERE, '../data');
const store = openDb(path.join(dataDir, 'ops.db'));
console.log(JSON.stringify(store.runRetention(Date.now())));
store.close();
