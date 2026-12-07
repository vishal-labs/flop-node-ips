# get_ip: FLOP testnet validator → IP / subnet / provider map

Builds a CSV of every FLOP testnet validator with its public IPv4, `/24`, ASN, hosting provider and country,
plus a summary of provider concentration and `/24` subnets shared by several validators.

## How it works

1. **On-chain export** (read-only RPC, about 20s): the validator set, session keys (including the
   authority-discovery key), on-chain identity, and explorer status/stake.
2. **Cache check:** compares the on-chain list with `data/cache.json`. It crawls only when a validator is new,
   has rotated its session keys, or has stale data. The crawl uses Parity's
   [subp2p-explorer](https://github.com/lexnv/subp2p-explorer) at a pinned commit; its `authority-check`
   resolves each validator's signed address record from the p2p DHT. The chain stores no IPs, so the DHT is
   the only source.
3. **Merge:** folds fresh results into the cache, adds ASN/provider (Team Cymru bulk whois, cached per IP)
   and writes the CSV and summary.

## Requirements

- Node.js 20+ and npm
- For the crawl only: git, Rust (`cargo`, via https://rustup.rs) and `protoc`
  (`brew install protobuf` on macOS, `apt install protobuf-compiler` on Debian/Ubuntu)
- Outbound access to `testnet.flop.network` (443), the p2p network (TCP 30333) and `whois.cymru.com` (43)

## Usage

```sh
./run.sh                 # first run builds the crawler (a few minutes) and crawls (up to 10 min)
./run.sh                 # later runs reuse the cache; crawl only if something changed
./run.sh --refresh       # force a full re-crawl
./run.sh --no-crawl      # never crawl; rebuild the CSV from the cache
./run.sh --help          # all options and environment variables
```

Results go in `output/latest/`: `validators-with-ips.csv` and `summary.txt`. Logs are in `logs/`.

Cache policy (environment variables): `MAX_AGE_DAYS=7` (re-check found validators after this long),
`NEGATIVE_TTL_HOURS=24` (re-check validators that had no public IP), `ASN_TTL_DAYS=30`.
A crawl always covers the whole authority set, so it refreshes every validator it finds.

## Handling the output

The output maps other operators' validator accounts to their server IPs. Keep it internal and do not post it
publicly. Files are written owner-only (0600). `data/`, `output/` and `logs/` are excluded from `pack.sh`
and `.gitignore`.
