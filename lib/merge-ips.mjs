// Step 3: update the cache from a fresh DHT report (if any), then build the final CSV and summary
// from the on-chain validator list plus cached IP/ASN data.
// Usage: node lib/merge-ips.mjs [--report report.json] <validators-onchain.csv> <cache.json> <out.csv> <summary.txt>
// Env: ASN_TTL_DAYS (default 30): how long an IP's ASN/provider lookup is reused.
import fs from 'node:fs';
import dns from 'node:dns/promises';
import net from 'node:net';
import { encodeAddress } from '@polkadot/util-crypto';
import { logger, csvEscape, parseCsvLine } from './log.mjs';
import { loadCache, saveCache } from './cache.mjs';

const log = logger('merge');
const args = process.argv.slice(2);
let reportPath = null;
if (args[0] === '--report') { reportPath = args[1]; args.splice(0, 2); }
const [csvPath, cachePath, outPath, summaryPath] = args;
if (!csvPath || !cachePath || !outPath || !summaryPath) {
  log.error('usage: node lib/merge-ips.mjs [--report report.json] <validators-onchain.csv> <cache.json> <out.csv> <summary.txt>');
  process.exit(2);
}
const ASN_TTL_DAYS = Number(process.env.ASN_TTL_DAYS ?? 30);
const now = new Date().toISOString();

const ipv4Of = s => s?.match(/\/ip4\/(\d+\.\d+\.\d+\.\d+)(\/|$)/)?.[1];
const isPublic = ip => {
  const [a, b] = ip.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224);
};
const publicIps = a => [...new Set([...(a.addresses ?? []).map(x => x.address_short), ...(a.identify_addresses ?? [])]
  .map(ipv4Of).filter(ip => ip && isPublic(ip)))];

// --- load inputs -------------------------------------------------------------
const cache = loadCache(cachePath, log);
const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
const cols = parseCsvLine(lines[0]);
for (const extra of ['ip_checked_at']) if (!cols.includes(extra)) cols.push(extra);
const col = Object.fromEntries(cols.map((c, i) => [c, i]));
for (const need of ['account', 'authority_discovery_key', 'ip', 'subnet_24', 'asn', 'provider', 'country', 'peer_id', 'agent_version', 'has_dht_record']) {
  if (!(need in col)) { log.error(`${csvPath} is missing column "${need}"`); process.exit(1); }
}
const rows = lines.slice(1).map(l => { const r = parseCsvLine(l); while (r.length < cols.length) r.push(''); return r; });

// --- fold a fresh crawl into the cache ----------------------------------------
const stats = { refreshed: 0, newlyFound: 0, keptStale: 0, negative: 0 };
if (reportPath) {
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  if (!Array.isArray(report.authorities)) { log.error(`${reportPath} has no "authorities" array; is it an authority-check --json report?`); process.exit(1); }
  const byAuthority = new Map(report.authorities.map(a => [a.authority_ss58, a]));
  log.info(`report: ${report.authorities.length} authorities, ${report.authorities.filter(a => a.has_dht_record).length} with a DHT record`);

  for (const r of rows) {
    const acct = r[col.account], ad = r[col.authority_discovery_key];
    if (!ad) continue;
    const prev = cache.validators[acct];
    const keyChanged = prev && prev.ad_key !== ad;
    const a = byAuthority.get(encodeAddress(ad, 42));
    const ips = a ? publicIps(a) : [];
    if (ips.length) {
      if (!prev?.found || keyChanged) stats.newlyFound++; else stats.refreshed++;
      cache.validators[acct] = { ad_key: ad, ips, peer_id: a.peer_id ?? '', agent_version: a.agent_version ?? '',
        has_dht_record: !!a.has_dht_record, found: true, checked_at: now, seen_at: now };
    } else if (prev?.found && !keyChanged) {
      // Not reachable this time, but we know where it was: keep the last good data, retry next time it is stale.
      stats.keptStale++;
    } else {
      stats.negative++;
      cache.validators[acct] = { ad_key: ad, ips: [], peer_id: a?.peer_id ?? '', agent_version: a?.agent_version ?? '',
        has_dht_record: !!a?.has_dht_record, found: false, checked_at: now, seen_at: prev?.seen_at ?? null };
    }
  }
  log.info(`cache update: ${stats.newlyFound} new/changed with IP, ${stats.refreshed} refreshed, ${stats.keptStale} unreachable now (kept last known IP), ${stats.negative} with no public IP`);
} else {
  log.info('no crawl this run; building output from cache only');
}

// --- ASN / provider, cached per IP ------------------------------------------------
// Team Cymru DNS: <reversed-ip>.origin.asn.cymru.com -> ASN; AS<n>.asn.cymru.com -> name.
const resolver = new dns.Resolver({ timeout: 4000, tries: 2 });
const asNameCache = new Map();
let asnLookups = 0, asnFailures = 0;
const asnFresh = c => c?.asn && (Date.now() - Date.parse(c.checked_at)) / 8.64e7 < ASN_TTL_DAYS;
async function lookupAsn(ip) {
  asnLookups++;
  let info = { asn: '', provider: '', country: '', checked_at: now };
  try {
    const rev = ip.split('.').reverse().join('.');
    const origin = (await resolver.resolveTxt(`${rev}.origin.asn.cymru.com`))[0].join('').split('|').map(s => s.trim());
    const asn = origin[0].split(' ')[0];
    if (!asNameCache.has(asn)) asNameCache.set(asn, resolver.resolveTxt(`AS${asn}.asn.cymru.com`).then(t => t[0].join('').split('|').map(s => s.trim())));
    const desc = await asNameCache.get(asn);
    info = { asn: `AS${asn}`, provider: desc[4] ?? '', country: origin[2] || desc[1] || '', checked_at: now };
  } catch (e) {
    asnFailures++;
    log.debug(`ASN lookup failed for ${ip}: ${e.code ?? e.message}`);
  }
  cache.asn[ip] = info;
}
// Team Cymru bulk whois (whois.cymru.com:43): all IPs in one TCP session, fast and not rate limited.
// Reply lines: "AS | IP | BGP Prefix | CC | Registry | Allocated | AS Name".
function bulkWhois(ips, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const sock = net.connect(43, 'whois.cymru.com', () => sock.write(`begin\nverbose\n${ips.join('\n')}\nend\n`));
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error('whois timeout')));
    sock.on('data', d => { buf += d; });
    sock.on('error', reject);
    sock.on('close', () => {
      const out = new Map();
      for (const line of buf.split('\n')) {
        const f = line.split('|').map(s => s.trim());
        if (f.length < 7 || !/^\d+$/.test(f[0])) continue;
        out.set(f[1], { asn: `AS${f[0]}`, provider: f[6], country: f[3], checked_at: now });
      }
      resolve(out);
    });
  });
}

async function prefetchAsn(ips, concurrency = 4) {
  let todo = [...new Set(ips)].filter(ip => !asnFresh(cache.asn[ip]));
  if (!todo.length) return;
  log.info(`looking up ASN/provider for ${todo.length} IPs via Team Cymru bulk whois`);
  try {
    const res = await bulkWhois(todo);
    for (const [ip, info] of res) { cache.asn[ip] = info; asnLookups++; }
    todo = todo.filter(ip => !res.has(ip));
    if (todo.length) log.warn(`bulk whois had no answer for ${todo.length} IPs; trying DNS for those`);
  } catch (e) {
    log.warn(`bulk whois failed (${e.message}); falling back to DNS lookups`);
  }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
    while (next < todo.length) await lookupAsn(todo[next++]);
  }));
}
const asnInfo = ip => cache.asn[ip] ?? { asn: '', provider: '', country: '' };

// --- build the CSV from on-chain rows + cache -----------------------------------------
const current = r => { const e = cache.validators[r[col.account]]; return e && e.ad_key === r[col.authority_discovery_key] ? e : null; };
await prefetchAsn(rows.flatMap(r => current(r)?.ips ?? []));
let withIp = 0, notLooked = 0;
for (const r of rows) {
  const e = current(r);
  if (!e) { notLooked++; continue; }
  const infos = e.ips.map(asnInfo);
  r[col.ip] = e.ips.join(' ');
  r[col.subnet_24] = [...new Set(e.ips.map(ip => `${ip.split('.').slice(0, 3).join('.')}.0/24`))].join(' ');
  r[col.asn] = [...new Set(infos.map(i => i.asn).filter(Boolean))].join(' ');
  r[col.provider] = [...new Set(infos.map(i => i.provider).filter(Boolean))].join(' | ');
  r[col.country] = [...new Set(infos.map(i => i.country).filter(Boolean))].join(' ');
  r[col.peer_id] = e.peer_id;
  r[col.agent_version] = e.agent_version;
  r[col.has_dht_record] = String(e.has_dht_record);
  r[col.ip_checked_at] = e.checked_at;
  if (e.ips.length) withIp++;
}
log.info(`ASN lookups: ${asnLookups} new, rest reused from cache`);
if (asnFailures) log.warn(`${asnFailures} ASN lookups failed; those rows have an IP but no provider (retried next run)`);
for (const [ip, v] of Object.entries(cache.asn)) if (!v.asn) delete cache.asn[ip]; // do not cache failures
if (notLooked) log.warn(`${notLooked} validators have no cached lookup yet (no authority-discovery key, or crawl skipped)`);

saveCache(cachePath, cache);
log.info(`cache saved: ${cachePath}`);
fs.writeFileSync(outPath, [cols.join(','), ...rows.map(r => r.map(csvEscape).join(','))].join('\n') + '\n', { mode: 0o600 });
log.info(`wrote ${outPath}: ${rows.length} validators, ${withIp} with a public IPv4`);

// --- summary: provider concentration and shared /24 subnets -----------------------
const by24 = new Map(), byAsn = new Map();
for (const r of rows) {
  for (const s of r[col.subnet_24].split(' ').filter(Boolean)) by24.set(s, [...(by24.get(s) ?? []), r[col.account]]);
  if (r[col.asn]) { const k = `${r[col.asn]} ${r[col.provider]}`.trim(); byAsn.set(k, (byAsn.get(k) ?? 0) + 1); }
}
const out = [];
out.push(`Validators: ${rows.length}; with public IPv4: ${withIp}; data from ${reportPath ? 'fresh crawl + cache' : 'cache only'}`, '');
out.push('Validators per ASN / provider:');
[...byAsn].sort((a, b) => b[1] - a[1]).forEach(([k, n]) => out.push(`  ${String(n).padStart(4)}  ${k}`));
const shared = [...by24].filter(([, v]) => v.length > 1).sort((a, b) => b[1].length - a[1].length);
out.push('', `/24 subnets shared by more than one validator: ${shared.length}`);
shared.forEach(([s, v]) => { out.push(`  ${s}  (${v.length})`); v.forEach(a => out.push(`      ${a}`)); });
fs.writeFileSync(summaryPath, out.join('\n') + '\n', { mode: 0o600 });
log.info(`wrote ${summaryPath}`);
process.stdout.write(out.join('\n') + '\n');
