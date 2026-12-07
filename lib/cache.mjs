// Persistent cache shared across runs: data/cache.json (owner-only).
//   validators[account] = { ad_key, ips[], peer_id, agent_version, has_dht_record, found, checked_at, seen_at }
//     found=false means the last crawl looked for it and got no public IPv4 (negative result).
//   asn[ip] = { asn, provider, country, checked_at }
import fs from 'node:fs';
import path from 'node:path';

export const CACHE_VERSION = 1;

export function loadCache(file, log) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (c.version !== CACHE_VERSION) { log?.warn(`cache ${file} has version ${c.version}, expected ${CACHE_VERSION}; starting fresh`); return empty(); }
    c.validators ??= {}; c.asn ??= {};
    return c;
  } catch (e) {
    if (e.code !== 'ENOENT') log?.warn(`cannot read cache ${file} (${e.message}); starting fresh`);
    return empty();
  }
}

export function saveCache(file, cache) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  cache.updated_at = new Date().toISOString();
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file); // atomic replace, so an interrupted run never leaves a half-written cache
}

const empty = () => ({ version: CACHE_VERSION, validators: {}, asn: {} });

const hours = iso => (Date.now() - Date.parse(iso)) / 3.6e6;

// Why a validator needs a fresh DHT lookup, or null if the cached entry is still good.
export function staleReason(entry, adKey, { maxAgeDays, negativeTtlHours }) {
  if (!adKey) return null; // without an authority-discovery key it cannot be looked up at all
  if (!entry) return 'new';
  if (entry.ad_key !== adKey) return 'session keys rotated';
  if (!entry.found && hours(entry.checked_at) >= negativeTtlHours) return `not found last time (${Math.round(hours(entry.checked_at))}h ago)`;
  if (entry.found && hours(entry.checked_at) >= maxAgeDays * 24) return `older than ${maxAgeDays}d`;
  return null;
}
