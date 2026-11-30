#!/usr/bin/env node
// Headless runner for the revenue motion model (src/engine/motion.ts).
//
//   npm run model -- <inputs.json> [--actuals <actuals.json>] [--as-of YYYY-MM] [--json] [--out <file>]
//   OPPTYCON_MODEL_INPUTS=<inputs.json> npm run model
//
// Prints ARR and cash (separately), each gate's status and the exit view.
// Inputs are checked against schema/model-inputs.schema.json first.
//
// Real company inputs must live OUTSIDE this repository. The runner refuses an
// inputs, actuals or output path inside the repo, except the made-up files in
// samples/. Needs Node 22.18+ (runs the TypeScript engine directly).
import { readFileSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020Module from 'ajv/dist/2020.js';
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
  console.error(`Refusing ${what} inside the repository (${rel}). Keep real inputs and results outside the repo; only the made-up files in samples/ may live here.`);
  process.exit(2);
}

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
const actualsPath = opt('--actuals');
const asOf = opt('--as-of');
const outPath = opt('--out');
const asJson = flag('--json');
const inputsPath = args[0] || process.env.OPPTYCON_MODEL_INPUTS;

if (!inputsPath) {
  console.error('Usage: npm run model -- <inputs.json> [--actuals <actuals.json>] [--as-of YYYY-MM] [--json] [--out <file>]\n       or set OPPTYCON_MODEL_INPUTS. Try: npm run model -- samples/model-inputs.sample.json');
  process.exit(1);
}
guard(inputsPath, 'an inputs file', true);
if (actualsPath) guard(actualsPath, 'an actuals file', true);
if (outPath) guard(outPath, 'an output file', false);

const inputs = JSON.parse(readFileSync(inputsPath, 'utf8'));
const actuals = actualsPath ? JSON.parse(readFileSync(actualsPath, 'utf8')) : {};

// 1. Structure: JSON Schema.
const Ajv2020 = Ajv2020Module.default || Ajv2020Module;
const schema = JSON.parse(readFileSync(join(REPO, 'schema/model-inputs.schema.json'), 'utf8'));
const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
if (!validate(inputs)) {
  console.error('Inputs do not match schema/model-inputs.schema.json:');
  for (const e of validate.errors) console.error(`- ${e.instancePath || '(root)'} ${e.message}`);
  process.exit(1);
}

// 2. Meaning (references, sums, terms) and the run itself.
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
  const cur = result.reportingCurrency;
  const money = (n) => `${cur} ${Math.round(n).toLocaleString('en-US')}`;
  const pct = (n) => (n === null || n === undefined ? 'n/a' : `${(n * 100).toFixed(1)}%`);
  const shareMetric = /Share|grr|nrr|Growth|utilisation/;

  console.log(`\n${result.label || 'Revenue motion'}  (reporting in ${cur})\n`);
  console.log(`Opening ARR ${money(result.opening.arr)}\n`);
  console.log('ARR (recurring lines only) and cash, by year');
  console.log('Year  Months     Exit ARR   Recurring revenue   Non-recurring revenue   Total revenue   Cash collected');
  for (const y of result.years) {
    console.log(
      `${y.year} ${String(y.months).padStart(7)} ${money(y.exitARR).padStart(12)} ${money(y.recurringRevenue).padStart(19)} ${money(y.nonRecurringRevenue).padStart(23)} ${money(y.revenue).padStart(15)} ${money(y.cash).padStart(16)}`,
    );
  }
  console.log('\nRevenue by line');
  for (const y of result.years) {
    console.log(`  ${y.year}: ` + Object.entries(y.byLine).map(([k, v]) => `${k} ${money(v)}`).join(' · '));
  }

  if (result.gates.length) {
    console.log('\nGates');
    for (const g of result.gates) {
      const fmt = (v) => (v === null ? 'n/a' : !g.line && shareMetric.test(g.metric) ? pct(v) : Math.round(v).toLocaleString('en-US'));
      const target = !g.line && shareMetric.test(g.metric) ? pct(g.target) : g.target.toLocaleString('en-US');
      const what = g.line ? `${g.line} ${g.metric}` : g.metric;
      console.log(`  ${g.month} ${g.id}: ${what} ${g.op} ${target} · plan ${fmt(g.planValue)} (${g.planStatus}) · actual ${g.actualValue === null ? '-' : fmt(g.actualValue)} (${g.actualStatus})`);
      if (g.triggered) console.log(`    MISSED → ${g.ifMissed}`);
      else if (g.planStatus === 'misses') console.log(`    plan misses → ${g.ifMissed}`);
    }
  }

  const e = result.exit;
  const last = result.monthly[result.monthly.length - 1];
  console.log(`\nExit view at ${e.month}`);
  console.log(`  ARR ${money(e.arr)} · revenue TTM ${money(e.revenueTTM)} · cash TTM ${money(e.cashTTM)}`);
  console.log(`  Gross retention ${pct(e.grr)} · net retention ${pct(e.nrr)} · ARR growth ${pct(e.arrGrowth)}`);
  console.log(`  Largest client ${pct(e.largestClientShareOfARR)} of ARR · top 5 ${pct(e.top5ShareOfARR)} (${e.concentrationSource})`);
  console.log(`  Recurring share of total revenue ${pct(e.recurringShareTTM)} · accounts on 2+ lines ${pct(e.multiLineShare)}`);
  console.log(`  Capacity: ${last.billablePeople} billable people, utilisation ${pct(last.utilisation)}, unserved hours this month ${Math.round(last.unservedHours)}`);
  console.log('');
}
