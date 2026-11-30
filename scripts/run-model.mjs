#!/usr/bin/env node
// Headless runner for the revenue motion model (src/engine/motion.ts).
//
//   npm run model -- <inputs.json> [--actuals <actuals.json>] [--as-of YYYY-MM] [--scenarios] [--json] [--out <file>]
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
import { computeRevenueMotion, runScenarios } from '../src/engine/motion.ts';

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
const wantScenarios = flag('--scenarios');
const inputsPath = args[0] || process.env.OPPTYCON_MODEL_INPUTS;

if (!inputsPath) {
  console.error('Usage: npm run model -- <inputs.json> [--actuals <actuals.json>] [--as-of YYYY-MM] [--scenarios] [--json] [--out <file>]\n       or set OPPTYCON_MODEL_INPUTS. Try: npm run model -- samples/model-inputs.sample.json');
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
let result, scen = null;
try {
  result = computeRevenueMotion(inputs, actuals, asOf);
  // Scenario run: when the inputs define scenarios, or with --scenarios (engine defaults).
  if (inputs.scenarios || wantScenarios) scen = runScenarios(inputs, actuals, asOf);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

// The JSON keeps the base result at the top level (unchanged shape) and adds the
// scenario summaries side by side when a scenario run was made.
const brief = (r) => ({ years: r.years, exit: r.exit, gates: r.gates, ...(r.bands ? { bands: r.bands } : {}) });
const output = scen
  ? { ...result, scenarios: { adjust: scen.adjust, low: brief(scen.low), base: brief(scen.base), high: brief(scen.high) } }
  : result;

if (outPath) writeFileSync(outPath, JSON.stringify(output, null, 2));
// No process.exit after writing: it would cut piped output short.
if (asJson) process.stdout.write(JSON.stringify(output, null, 2) + '\n');
else printSummary(result, scen);

function printSummary(result, scen) {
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

  if (result.bands) {
    const b = result.bands;
    console.log(`\nRevenue range (P${b.percentiles[0]} / expected / P${b.percentiles[1]}), from service-line variance`);
    const row = (p) => `  ${p.period.padEnd(8)} ${money(p.low).padStart(15)} ${money(p.expected).padStart(15)} ${money(p.high).padStart(15)}   ` +
      Object.entries(p.lines).map(([k, v]) => `${k} ${money(v.low)}–${money(v.high)}`).join(' · ');
    console.log(`  ${'Period'.padEnd(8)} ${'Low'.padStart(15)} ${'Expected'.padStart(15)} ${'High'.padStart(15)}`);
    for (const p of b.years) console.log(row(p));
    for (const p of b.quarters) console.log(row(p));
  }

  const squeezed = result.monthly.filter((m) => m.squeeze.length || m.retainerHoursShortfall > 1e-9);
  console.log('\nCapacity squeeze (service lines that lost hours)');
  if (!squeezed.length) console.log('  none: demand fit capacity every month');
  for (const m of squeezed) {
    const parts = m.squeeze.map((s) => `${s.line} −${Math.round(s.lostHours)} h (${money(s.lostRevenue)})`);
    if (m.retainerHoursShortfall > 1e-9) parts.unshift(`retainer hours −${Math.round(m.retainerHoursShortfall)} h`);
    console.log(`  ${m.month}: ${parts.join(' · ')}`);
  }

  const srcLines = result.monthly[0] && Object.values(result.monthly[0].lines).filter((l) => l.bySource);
  if (srcLines && srcLines.length) {
    console.log('\nService revenue by incident source');
    for (const y of result.years) {
      const tot = { panel: 0, partner: 0, existingClient: 0, direct: 0 };
      for (const m of result.monthly) if (m.month.startsWith(String(y.year))) for (const k of Object.keys(tot)) tot[k] += m.bySource[k];
      console.log(`  ${y.year}: ` + Object.entries(tot).map(([k, v]) => `${k} ${money(v)}`).join(' · '));
    }
  }

  if (scen) {
    const a = scen.adjust;
    const desc = (x) => `new units ×${x.newUnits}, renewal ×${x.renewal}, churn ×${x.churn}, prices ${x.prices}`;
    console.log('\nScenarios (low / base / high)');
    console.log(`  low:  ${desc(a.low)}\n  high: ${desc(a.high)}`);
    console.log(`  ${'Year'.padEnd(6)} ${'ARR low'.padStart(15)} ${'ARR base'.padStart(15)} ${'ARR high'.padStart(15)}   ${'Cash low'.padStart(15)} ${'Cash base'.padStart(15)} ${'Cash high'.padStart(15)}`);
    scen.base.years.forEach((y, i) => {
      const l = scen.low.years[i], h = scen.high.years[i];
      console.log(`  ${String(y.year).padEnd(6)} ${money(l.exitARR).padStart(15)} ${money(y.exitARR).padStart(15)} ${money(h.exitARR).padStart(15)}   ${money(l.cash).padStart(15)} ${money(y.cash).padStart(15)} ${money(h.cash).padStart(15)}`);
    });
    const ex = (k, f) => `  ${k.padEnd(24)} ${f(scen.low.exit).padStart(15)} ${f(scen.base.exit).padStart(15)} ${f(scen.high.exit).padStart(15)}`;
    console.log(`  Exit view at ${scen.base.exit.month}`);
    console.log(ex('Gross retention', (e) => pct(e.grr)));
    console.log(ex('Net retention', (e) => pct(e.nrr)));
    console.log(ex('ARR growth', (e) => pct(e.arrGrowth)));
    console.log(ex('Largest client of ARR', (e) => pct(e.largestClientShareOfARR)));
    console.log(ex('Recurring share', (e) => pct(e.recurringShareTTM)));
    if (scen.base.gates.length) {
      console.log('  Gates (plan status)');
      scen.base.gates.forEach((g, i) => console.log(`  ${g.id.padEnd(24)} ${scen.low.gates[i].planStatus.padStart(15)} ${g.planStatus.padStart(15)} ${scen.high.gates[i].planStatus.padStart(15)}`));
    }
  }
  console.log('');
}
