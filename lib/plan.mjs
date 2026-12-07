// Step 2a: compare the on-chain validator list with the cache and decide whether a DHT crawl is needed.
// Usage: node lib/plan.mjs <validators-onchain.csv> <cache.json>
// Prints the number of validators that need a lookup on stdout (for run.sh); details go to the log.
// Env: MAX_AGE_DAYS (default 7), NEGATIVE_TTL_HOURS (default 24)
import fs from 'node:fs';
import { logger, parseCsvLine } from './log.mjs';
import { loadCache, staleReason } from './cache.mjs';

const log = logger('plan');
const [csvPath, cachePath] = process.argv.slice(2);
if (!csvPath || !cachePath) { log.error('usage: node lib/plan.mjs <validators-onchain.csv> <cache.json>'); process.exit(2); }
const opts = { maxAgeDays: Number(process.env.MAX_AGE_DAYS ?? 7), negativeTtlHours: Number(process.env.NEGATIVE_TTL_HOURS ?? 24) };

const cache = loadCache(cachePath, log);
const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
const cols = parseCsvLine(lines[0]);
const iAcct = cols.indexOf('account'), iAd = cols.indexOf('authority_discovery_key');

const needs = [];
let fresh = 0, noKey = 0;
for (const line of lines.slice(1)) {
  const r = parseCsvLine(line);
  const acct = r[iAcct], ad = r[iAd];
  if (!ad) { noKey++; continue; }
  const why = staleReason(cache.validators[acct], ad, opts);
  if (why) needs.push([acct, why]); else fresh++;
}

log.info(`cache: ${Object.keys(cache.validators).length} validators${cache.updated_at ? `, last updated ${cache.updated_at}` : ' (empty)'}`);
log.info(`on chain: ${lines.length - 1} validators; up to date in cache: ${fresh}; need lookup: ${needs.length}; no authority-discovery key: ${noKey}`);
const byReason = needs.reduce((m, [, why]) => m.set(why.replace(/\(.*\)/, '').trim(), (m.get(why.replace(/\(.*\)/, '').trim()) ?? 0) + 1), new Map());
for (const [why, n] of byReason) log.info(`  ${n} x ${why}`);
for (const [acct, why] of needs.slice(0, 20)) log.debug(`  ${acct}: ${why}`);
process.stdout.write(`${needs.length}\n`);
