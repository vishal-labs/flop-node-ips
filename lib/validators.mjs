// Step 1 (read-only): export the validator set and session keys from chain state to CSV.
// Usage: node lib/validators.mjs <out.csv>
// Env: FLOP_RPC (default https://testnet.flop.network/), FLOP_EXPLORER (default https://testnet.flopscan.io)
import fs from 'node:fs';
import { ApiPromise, HttpProvider } from '@polkadot/api';
import { logger, withRetry, csvEscape } from './log.mjs';

const log = logger('validators');
const RPC = process.env.FLOP_RPC || 'https://testnet.flop.network/';
const EXPLORER = process.env.FLOP_EXPLORER || 'https://testnet.flopscan.io';
const EXPECTED_GENESIS = process.env.FLOP_GENESIS || '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const OUT = process.argv[2];
if (!OUT) { log.error('usage: node lib/validators.mjs <out.csv>'); process.exit(2); }

const toFlop = raw => {
  if (raw === undefined || raw === null || raw === '') return '';
  const v = BigInt(raw), whole = v / 10n ** 18n, frac = (v % 10n ** 18n).toString().padStart(18, '0').slice(0, 3);
  return `${whole}.${frac}`;
};

log.info(`connecting to ${RPC}`);
const api = await withRetry(() => ApiPromise.create({ provider: new HttpProvider(RPC, {}, 120000), noInitWarn: true, throwOnConnect: true }), { log, what: 'RPC connect' });
try {
  const genesis = api.genesisHash.toHex();
  if (genesis !== EXPECTED_GENESIS) throw new Error(`genesis mismatch: got ${genesis}, expected ${EXPECTED_GENESIS}`);
  const head = await api.rpc.chain.getFinalizedHead();
  const block = (await api.rpc.chain.getHeader(head)).number.toNumber();
  const at = await api.at(head);
  log.info(`chain ok (${(await api.rpc.system.chain()).toString()}), reading state at finalized block ${block}`);

  const active = new Set((await at.query.session.validators()).map(String));
  log.info(`session.validators: ${active.size} accounts`);
  const nextKeys = await at.query.session.nextKeys.entries();
  log.info(`session.nextKeys: ${nextKeys.length} accounts with registered session keys`);
  const keysBy = new Map(nextKeys.map(([k, v]) => [String(k.args[0]), v.isSome ? v.unwrap().toJSON() : {}]));

  // Explorer is optional enrichment (status, stake); continue without it if unreachable.
  const explorer = new Map();
  try {
    for (let off = 0; ; off += 100) {
      const r = await withRetry(async () => {
        const res = await fetch(`${EXPLORER}/api/validators?limit=100&offset=${off}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      }, { log, what: 'explorer validators page' });
      r.data.forEach(v => explorer.set(v.address, v));
      if (!r.pagination?.hasMore || !r.data.length) break;
    }
    log.info(`explorer: ${explorer.size} validator records`);
  } catch (e) {
    log.warn(`explorer unavailable, continuing with chain data only: ${e.message}`);
  }

  const accounts = [...new Set([...active, ...keysBy.keys(), ...explorer.keys()])].sort();
  const rows = [];
  let withIdentity = 0;
  for (const [i, acct] of accounts.entries()) {
    let identity = '';
    try {
      const id = await at.query.identity.identityOf(acct);
      if (id.isSome) {
        const j = id.unwrap().toHuman();
        identity = (Array.isArray(j) ? j[0] : j)?.info?.display?.Raw ?? '';
        if (identity) withIdentity++;
      }
    } catch (e) { log.debug(`identity lookup failed for ${acct}: ${e.message}`); }
    const keys = keysBy.get(acct) ?? {};
    const e = explorer.get(acct) ?? {};
    rows.push({
      account: acct,
      in_session_set: active.has(acct),
      explorer_status: e.status ?? '',
      sponsored_stake_flop: toFlop(e.sponsoredStake),
      identity,
      authority_discovery_key: keys.authorityDiscovery ?? '',
      babe_key: keys.babe ?? '',
      ip: '', subnet_24: '', asn: '', provider: '', country: '',
      peer_id: '', agent_version: '', has_dht_record: '',
    });
    if ((i + 1) % 50 === 0) log.debug(`processed ${i + 1}/${accounts.length}`);
  }
  const missingAd = rows.filter(r => !r.authority_discovery_key).length;
  if (missingAd) log.warn(`${missingAd} accounts have no authority-discovery key; they cannot be located in the DHT`);

  const cols = Object.keys(rows[0]);
  fs.writeFileSync(OUT, [cols.join(','), ...rows.map(r => cols.map(c => csvEscape(r[c])).join(','))].join('\n') + '\n', { mode: 0o600 });
  log.info(`wrote ${rows.length} rows to ${OUT} (in session set: ${active.size}, with on-chain identity: ${withIdentity}, block ${block})`);
} finally {
  await api.disconnect();
}
