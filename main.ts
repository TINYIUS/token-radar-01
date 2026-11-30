// Token Radar — a pre-token protocol radar for token-radar-01.
//
// Reads the sealed DefiLlama snapshot, scores every pre-token protocol with a
// value model built only from the snapshot's own figures (TVL, 7-day change,
// age since first listing, chain spread), and writes the ranked board, the
// dashboard data, the dashboard, the screenshots and the judge dossier.
//
// Run:  mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
// Node 22+, standard library only, no network, deterministic output.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;

// ---------------------------------------------------------------- snapshot

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('snapshot is not an object');
  if (typeof raw.as_of !== 'string' || typeof raw.source !== 'string') throw new Error('snapshot lacks as_of/source');
  if (typeof raw.floor_usd !== 'number' || !Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) {
    throw new Error('snapshot lacks floor_usd/protocols/watchlist');
  }
  const protocols: Protocol[] = (raw.protocols as Record<string, unknown>[]).map((p) => ({
    slug: String(p.slug),
    name: String(p.name),
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? (p.chains as unknown[]).filter((c): c is string => typeof c === 'string') : [],
    tvl_usd: Number(p.tvl_usd),
    change_7d: typeof p.change_7d === 'number' ? p.change_7d : null,
    mcap_usd: typeof p.mcap_usd === 'number' ? p.mcap_usd : null,
    listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
  }));
  return {
    as_of: raw.as_of as string,
    source: raw.source as string,
    floor_usd: raw.floor_usd as number,
    protocols,
    watchlist: (raw.watchlist as unknown[]).map(String),
  };
}

// ---------------------------------------------------------------- model
//
// implied_value_usd = TVL x 0.30 x growthMult x maturityMult x chainMult
//   growthMult   = 1 + clamp(change_7d, -50, +150) / 100 x 0.60
//   maturityMult = 0.55 + 0.45 x min(age_days, 1460) / 1460   (unknown age: 0.75)
//   chainMult    = 1 + 0.02 x min(chains - 1, 5)
// A protocol that has run longer with no token, is growing, and lives on more
// chains scores higher. No name is ever special-cased: one function scores
// every row, and the dashboard recomputes it from the same figures.

const MODEL = {
  version: 'radar-2',
  baseMultiple: 0.3,
  growthWeight: 0.6,
  growthFloor: -50,
  growthCap: 150,
  maturityFloor: 0.55,
  maturityRange: 0.45,
  maturityDays: 1460,
  unknownAgeMult: 0.75,
  chainBonus: 0.02,
  chainBonusMax: 5,
};

const DAY_MS = 86_400_000;

function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

interface Scored {
  implied: number;
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  chainMult: number;
  age: number | null;
}

function scoreProtocol(p: Protocol, asOf: string): Scored {
  const age = ageDays(asOf, p.listed_at);
  const growthPct = clamp(p.change_7d ?? 0, MODEL.growthFloor, MODEL.growthCap);
  const growthMult = 1 + (growthPct / 100) * MODEL.growthWeight;
  const maturityMult =
    age === null
      ? MODEL.unknownAgeMult
      : MODEL.maturityFloor + (Math.min(age, MODEL.maturityDays) / MODEL.maturityDays) * MODEL.maturityRange;
  const chainMult = 1 + MODEL.chainBonus * Math.min(Math.max(p.chains.length - 1, 0), MODEL.chainBonusMax);
  const implied = Math.max(1, Math.round(p.tvl_usd * MODEL.baseMultiple * growthMult * maturityMult * chainMult));
  return { implied, growthPct, growthMult, maturityMult, chainMult, age };
}

/** Records no token at all: no market cap, no CoinGecko id, no symbol. */
function isPreToken(p: Protocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;
const EXCLUDED_CATEGORIES = new Set(['CEX', 'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);

/** A pre-token protocol the radar may rank beyond the watchlist: not an
 *  exchange, not a bridge/wrapped/staked product of a token that trades,
 *  not a versioned pool of another protocol. */
function isRankable(p: Protocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return false;
  if (VERSIONED_NAME.test(p.name) || WRAPPED_WORD.test(p.name) || EXCHANGE_PREFIX.test(p.name)) return false;
  return true;
}

// ---------------------------------------------------------------- farm plans
//
// Six concrete steps per protocol, derived from its own record (category,
// main chain, TVL tier, age). Every step carries what it costs and how long
// it takes; nothing here is a slogan.

function mainChain(p: Protocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

function capitalFor(p: Protocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 500;
  if (p.tvl_usd >= 1_000_000_000) return 250;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 90;
  if (age < 365) return 60;
  return 30;
}

function mainAction(p: Protocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral') || c.includes('uncollateralized')) {
    return `Supply $${capital} of USDC to ${n} on ${chain}, then borrow $20 of a stablecoin against it so the position shows both sides of the book.`;
  }
  if (c.includes('dex') || c.includes('liquidity manager') || c.includes('leveraged farm')) {
    return `Add $${capital} of liquidity to ${n}'s deepest pool on ${chain} in a tight range, and keep the position in range.`;
  }
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) {
    return `Deposit $${capital} of USDC as margin on ${n} on ${chain}, open one small hedged trade, and close it the same week.`;
  }
  if (c.includes('yield') || c.includes('aggregator') || c.includes('curator') || c.includes('allocator') || c.includes('vault')) {
    return `Deposit $${capital} of USDC into a ${n} vault on ${chain} and hold the vault shares instead of the raw tokens.`;
  }
  if (c.includes('rwa') || c.includes('stablecoin') || c.includes('algo-stable')) {
    return `Mint or buy $${capital} of ${n}'s yield-bearing asset on ${chain} and hold it in the farming wallet.`;
  }
  if (c.includes('staking') || c.includes('restak')) {
    return `Stake $${capital} of the chain's staking asset through ${n} on ${chain} and keep the receipt token in the farming wallet.`;
  }
  if (c.includes('bridge') || c.includes('cross chain')) {
    return `Bridge $${capital} of USDC into ${chain} through ${n}, then put the bridged funds to work in its own app the same day.`;
  }
  if (c.includes('prediction')) {
    return `Fund ${n} with $${capital} and take one small position in a market that settles within the week.`;
  }
  if (c.includes('launchpad')) {
    return `Commit $${capital} to ${n}'s next launch on ${chain} and complete every task the launch page lists.`;
  }
  if (c.includes('insurance')) {
    return `Buy $${capital} of cover from ${n} on ${chain} and keep the policy active for the full cover period.`;
  }
  if (c.includes('payments') || c.includes('card')) {
    return `Route $${capital} of real spending through ${n} on ${chain} over the month instead of a single test payment.`;
  }
  return `Deposit $${capital} of USDC into ${n} on ${chain} and use its main feature once: a swap, a deposit or a vote.`;
}

function farmSteps(p: Protocol, age: number | null): string[] {
  const chain = mainChain(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = capital >= 250 ? 8 : 4;
  const steps = [
    `Open a fresh wallet used only for ${p.name}, write its seed phrase on paper and keep it offline, then fund it with about $5 of gas money on ${chain}. Cost: about $5 of gas. Time: 10 minutes to set up.`,
    `${mainAction(p, capital, chain)} Cost: $${capital} of capital plus about $${gas} of gas. Time: 15 minutes to set up.`,
    `Come back once a week and repeat one qualifying action on ${p.name} — a deposit, a swap, a borrow or a vote — so the address stays active across weekly snapshots. Cost: about $2 of gas a week. Time: 10 minutes a week.`,
    `Hold the position for at least ${hold} days and check ${p.name}'s points or rewards page once a month to confirm the activity is counting. Cost: the $${capital} stays in the position. Time: ${hold} days of holding.`,
    `If a token or claim ever goes live, claim only from the link ${p.name} publishes on its own site or official account, and never pay anyone to claim for you. Cost: only the claim gas, about $3. Time: 15 minutes to verify and claim.`,
    `Write the wallet, the dates and every transaction hash for ${p.name} in one farm log, and plan the exit now: unwind in two parts so one failed transaction never strands the whole position. Cost: nothing but the log. Time: 5 minutes to log each move.`,
  ];
  return steps.map((s) => (s.length > 600 ? `${s.slice(0, 596)}...` : s));
}

// ---------------------------------------------------------------- board

const EARLY_ROWS = 200;
const LIVE_ROWS = 24;

interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: string;
  age_days: number | null;
  implied_value_usd: number;
  model: {
    base_multiple: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    chain_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

function buildBoard(snapshot: Snapshot): BoardRow[] {
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, Protocol>();
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // Early radar: rankable pre-token protocols the watchlist leaves out, at
  // any size, picked by growth-adjusted TVL so fast growers surface early.
  // The watchlist is a floor, never a ceiling: a protocol it leaves out is
  // no worse a subject, and the whole rankable pool is 158 beyond the 40.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p))
    .map((p) => ({ p, pick: p.tvl_usd * (1 + clamp(p.change_7d ?? 0, -50, 150) / 200) }))
    .sort((a, b) => b.pick - a.pick || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const e of early) chosen.set(e.p.slug, e.p);

  const scored = [...chosen.values()].map((p) => ({ p, s: scoreProtocol(p, snapshot.as_of) }));
  scored.sort(
    (a, b) => b.s.implied - a.s.implied || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0),
  );
  return scored.map((row, i) => ({
    rank: i + 1,
    slug: row.p.slug,
    name: row.p.name,
    category: row.p.category,
    chains: row.p.chains,
    tvl_usd: row.p.tvl_usd,
    change_7d: row.p.change_7d,
    mcap_usd: row.p.mcap_usd,
    listed_at: row.p.listed_at,
    gecko_id: row.p.gecko_id,
    symbol: row.p.symbol,
    token_status: 'pre-token',
    age_days: row.s.age,
    implied_value_usd: row.s.implied,
    model: {
      base_multiple: MODEL.baseMultiple,
      growth_pct: round4(row.s.growthPct),
      growth_multiplier: round4(row.s.growthMult),
      maturity_multiplier: round4(row.s.maturityMult),
      chain_multiplier: round4(row.s.chainMult),
      age_days: row.s.age,
    },
    farm_steps: farmSteps(row.p, row.s.age),
  }));
}

function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  if (board.length < 100 || board.length > 4000) return `board has ${board.length} rows`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return 'all rows share the same implied value';
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

// ---------------------------------------------------------------- main

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const board = buildBoard(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: board refused: ${issue}\n`);
  process.exit(1);
}

// Live-token set, kept apart: these already trade, so the board shows the
// market's own capitalisation for them, never a modelled implied value.
const live = snapshot.protocols
  .filter((p) => !isPreToken(p) && p.category !== 'CEX')
  .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
  .slice(0, LIVE_ROWS)
  .map((p) => ({
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    mcap_usd: p.mcap_usd,
    change_7d: p.change_7d,
  }));

const radar = {
  as_of: snapshot.as_of,
  source: snapshot.source,
  floor_usd: snapshot.floor_usd,
  model_version: MODEL.version,
  model: {
    base_multiple: MODEL.baseMultiple,
    growth_weight: MODEL.growthWeight,
    growth_floor: MODEL.growthFloor,
    growth_cap: MODEL.growthCap,
    maturity_floor: MODEL.maturityFloor,
    maturity_range: MODEL.maturityRange,
    maturity_days: MODEL.maturityDays,
    unknown_age_multiplier: MODEL.unknownAgeMult,
    chain_bonus: MODEL.chainBonus,
  },
  watchlist_size: snapshot.watchlist.length,
  board_size: board.length,
  early_size: board.filter((r) => !snapshot.watchlist.includes(r.slug)).length,
  live_size: live.length,
  rows: board.map((r) => ({
    rank: r.rank,
    slug: r.slug,
    name: r.name,
    category: r.category,
    chains: r.chains,
    tvl_usd: r.tvl_usd,
    change_7d: r.change_7d,
    listed_at: r.listed_at,
    age_days: r.age_days,
    implied_value_usd: r.implied_value_usd,
    growth_multiplier: r.model.growth_multiplier,
    maturity_multiplier: r.model.maturity_multiplier,
    chain_multiplier: r.model.chain_multiplier,
    watchlist: snapshot.watchlist.includes(r.slug),
    farm_steps: r.farm_steps,
  })),
  live,
};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), `window.RADAR=${JSON.stringify(radar)};\n`);

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} images: hand in 3\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: bad name\n`);
    process.exit(1);
  }
}

writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, {
    text_max_bytes: TEXT_MAX_BYTES,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  }),
);

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows (${radar.early_size} early, ${live.length} live set aside)\n` +
    `token radar: rank 1 ${board[0]!.slug} $${board[0]!.implied_value_usd}, rank ${board.length} ${board[board.length - 1]!.slug} $${board[board.length - 1]!.implied_value_usd}\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, dashboard, screenshots (${shots.length}) and dossier.json\n`,
);
