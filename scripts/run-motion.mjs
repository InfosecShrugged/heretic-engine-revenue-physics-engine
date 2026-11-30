#!/usr/bin/env node
// Headless runner for the revenue motion model (src/engine/motion.ts).
//
//   npm run motion -- <inputs.json> [--actuals <actuals.json>] [--as-of YYYY-MM] [--json] [--out <file>]
//   OPPTYCON_MOTION_INPUTS=<inputs.json> npm run motion
//
// Real company inputs must live OUTSIDE this repository. The runner refuses an
// inputs, actuals or output path inside the repo, except the fictional files in
// samples/. Needs Node 22.18+ (runs the TypeScript engine directly).
import { readFileSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRevenueMotion } from '../src/engine/motion.ts';

const REPO = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

function insideRepo(p) {
  const abs = existsSync(p) ? realpathSync(p) : resolve(p);
  const rel = relative(REPO, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) ? rel : null;
}

function guard(p, what, allowSamples) {
  const rel = insideRepo(p);
  if (rel === null) return;
  if (allowSamples && rel.startsWith(`samples${sep}`)) return;
  console.error(`Refusing ${what} inside the repository (${rel}). Keep real inputs and results outside the repo; only the fictional files in samples/ may live here.`);
  process.exit(2);
}

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
const actualsPath = opt('--actuals');
const asOf = opt('--as-of');
const outPath = opt('--out');
const asJson = flag('--json');
const inputsPath = args[0] || process.env.OPPTYCON_MOTION_INPUTS;

if (!inputsPath) {
  console.error('Usage: npm run motion -- <inputs.json> [--actuals <actuals.json>] [--as-of YYYY-MM] [--json] [--out <file>]\n       or set OPPTYCON_MOTION_INPUTS. Try: npm run motion -- samples/motion-fictional.json');
  process.exit(1);
}
guard(inputsPath, 'an inputs file', true);
if (actualsPath) guard(actualsPath, 'an actuals file', true);
if (outPath) guard(outPath, 'an output file', false);

const inputs = JSON.parse(readFileSync(inputsPath, 'utf8'));
const actuals = actualsPath ? JSON.parse(readFileSync(actualsPath, 'utf8')) : {};
let result;
try {
  result = computeRevenueMotion(inputs, actuals, asOf);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

if (outPath) writeFileSync(outPath, JSON.stringify(result, null, 2));
// No process.exit after writing: it would cut piped output short.
if (asJson) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
else printSummary(result);

function printSummary(result) {
const cur = result.currency;
const money = (n) => `${cur} ${Math.round(n).toLocaleString('en-US')}`;
const pct = (n) => (n === null || n === undefined ? 'n/a' : `${(n * 100).toFixed(1)}%`);

console.log(`\n${result.label || 'Revenue motion'}\n`);
console.log(`Opening ARR ${money(result.opening.arr)}\n`);
console.log('Year   Months  Recurring revenue   Non-recurring (cash only)   Total revenue      Cash collected     Exit ARR');
for (const y of result.years) {
  console.log(
    `${y.year}   ${String(y.months).padStart(6)}  ${money(y.recurringRevenue).padStart(17)}   ${money(y.nonRecurringRevenue).padStart(25)}   ${money(y.revenue).padStart(15)}   ${money(y.cash).padStart(15)}   ${money(y.exitARR).padStart(14)}`,
  );
}
console.log('\nRevenue by line');
for (const y of result.years) {
  console.log(`  ${y.year}: ` + Object.entries(y.byLine).map(([k, v]) => `${k} ${money(v)}`).join(' · '));
}
const e = result.exit;
console.log(`\nExit view at ${e.month}`);
console.log(`  ARR ${money(e.arr)} · revenue TTM ${money(e.revenueTTM)} · cash TTM ${money(e.cashTTM)}`);
console.log(`  Recurring share ${pct(e.recurringShareTTM)} · GRR ${pct(e.grr)} · NRR ${pct(e.nrr)} · ARR growth ${pct(e.arrGrowth)}`);
console.log(`  Top client ${pct(e.topClientShare)} · top 5 ${pct(e.top5Share)} (${e.concentrationSource}) · accounts on 2+ lines ${pct(e.multiLineShare)}`);
const last = result.monthly[result.monthly.length - 1];
console.log(`  Capacity: ${last.billablePeople} billable people, utilisation ${pct(last.utilisation)}, unserved hours this month ${Math.round(last.unservedHours)}`);
if (result.gates.length) {
  console.log('\nGates');
  for (const g of result.gates) {
    const v = g.planValue === null ? 'n/a' : Math.abs(g.planValue) <= 2 ? pct(g.planValue) : Math.round(g.planValue).toLocaleString('en-US');
    console.log(`  ${g.month} ${g.id}: ${g.metric} ${g.op} ${g.target} · plan ${v} (${g.planStatus}) · actual ${g.actualValue ?? '-'} (${g.actualStatus})${g.triggered ? `\n    IF MISSED → ${g.ifMissed}` : ''}`);
  }
}
console.log('');
}
