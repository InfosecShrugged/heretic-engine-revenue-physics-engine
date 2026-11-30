// Revenue motion model — one block per line type plus the cross-cutting rules.
// All inputs here are invented test numbers.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { computeRevenueMotion, checkGates, validateMotionInputs, monthLabel } from '../motion';
import type { MotionInputs } from '../motion';

const base = (over: Partial<MotionInputs> = {}): MotionInputs => ({
  currency: 'USD',
  planStartMonth: '2030-01',
  months: 24,
  retainers: [],
  subscriptions: [],
  platforms: [],
  services: [],
  capacity: { billablePeople: 0, hoursPerPersonMonthly: 0, targetUtilisation: 0 },
  crossSell: [],
  gates: [],
  ...over,
});

const direct = { directShare: 1 };
const close = (a: number, b: number, d = 6) => expect(a).toBeCloseTo(b, d);

describe('validation', () => {
  it('accepts the fictional sample', () => {
    const sample = JSON.parse(readFileSync(resolve(__dirname, '../../../samples/motion-fictional.json'), 'utf8'));
    expect(validateMotionInputs(sample)).toEqual([]);
  });
  it('rejects bad shares, unknown cross-sell lines and zero lag', () => {
    const errs = validateMotionInputs(base({
      retainers: [{ id: 'a', annualPrice: 1, termMonths: 12, billing: 'upfront', startingClients: 1, newClientsPerMonth: 0, renewalRate: 1.2, includedHoursPerYear: 0, hoursUtilisation: 0, channel: direct }],
      crossSell: [{ from: 'retainer:a', to: 'platform:x', rate: 0.1, lagMonths: 0 }],
    }));
    expect(errs.join('\n')).toMatch(/renewalRate/);
    expect(errs.join('\n')).toMatch(/unknown line platform:x/);
    expect(errs.join('\n')).toMatch(/lagMonths/);
    expect(() => computeRevenueMotion(base({ months: 0 }))).toThrow(/months/);
  });
  it('labels months across a year end', () => {
    expect(monthLabel('2030-11', 3)).toBe('2031-02');
  });
});

describe('retainers by tier', () => {
  const r = base({
    retainers: [{ id: 't', annualPrice: 12000, termMonths: 12, billing: 'upfront', startingClients: 12, newClientsPerMonth: 0, renewalRate: 0.5, includedHoursPerYear: 120, hoursUtilisation: 0.5, channel: direct }],
  });
  const out = computeRevenueMotion(r);

  it('starting clients renew evenly across the term and lose (1 - renewal) at each term end', () => {
    // 12 clients, one cohort of 1 per month; each renews once in year 1 at 50%.
    close(out.monthly[0].retainerClients, 12);
    close(out.monthly[1].retainerClients, 11.5); // cohort aged 11 renews in month 1
    close(out.monthly[11].retainerClients, 6.5);
    close(out.monthly[12].retainerClients, 6); // cohort started at month 0 renews in month 12
  });
  it('ARR is clients × annual price; upfront cash arrives at renewal, not monthly', () => {
    close(out.monthly[0].arr, 12 * 12000);
    close(out.monthly[0].cash, 0); // month 0: no cohort is at a term end
    close(out.monthly[1].cash, 0.5 * 12000); // the renewing half pays a year upfront
    close(out.monthly[1].revenue, 11.5 * 1000);
  });
  it('included hours used load billable capacity', () => {
    close(out.monthly[0].retainerHours, 12 * 120 / 12 * 0.5);
    close(out.monthly[0].retainerHoursShortfall, 60); // no capacity in this test
  });
  it('monthly billing collects cash as recognised', () => {
    const m = computeRevenueMotion(base({ retainers: [{ ...r.retainers[0], billing: 'monthly' }] }));
    for (const row of m.monthly) close(row.cash, row.revenue);
  });
  it('tiers and prices are inputs: two tier sets give proportional ARR', () => {
    const tiers = (p: number[]) => base({ months: 1, retainers: p.map((price, i) => ({ ...r.retainers[0], id: `t${i}`, annualPrice: price, startingClients: 1, renewalRate: 1 })) });
    close(computeRevenueMotion(tiers([10, 20, 40])).monthly[0].arr, 70);
    close(computeRevenueMotion(tiers([25, 50])).monthly[0].arr, 75);
  });
});

describe('subscriptions with churn and expansion per segment', () => {
  const out = computeRevenueMotion(base({
    months: 2,
    subscriptions: [
      { id: 'ind', kind: 'individual', pricePerSeatMonthly: 10, startingAccounts: 100, seatsPerAccount: 1, newAccountsPerMonth: 10, monthlyChurn: 0.1, monthlySeatExpansion: 0, channel: direct },
      { id: 'ent', kind: 'enterprise', pricePerSeatMonthly: 20, startingAccounts: 10, seatsPerAccount: 5, newAccountsPerMonth: 0, monthlyChurn: 0, monthlySeatExpansion: 0.1, channel: direct },
    ],
  }));
  it('individual: churn then new accounts', () => {
    close(out.monthly[0].lines['subscription:ind'].units, 100 * 0.9 + 10);
    close(out.monthly[0].lines['subscription:ind'].revenue, 100 * 10);
  });
  it('enterprise: seat expansion inside accounts is expansion MRR', () => {
    close(out.monthly[0].lines['subscription:ent'].subUnits!, 55);
    close(out.monthly[0].lines['subscription:ent'].revenue, 55 * 20);
    close(out.monthly[0].expansionMRR, 5 * 20);
    close(out.monthly[0].churnMRR, 10 * 10);
    close(out.monthly[0].newMRR, 10 * 10);
  });
  it('enterprise accounts count as accounts, individuals do not', () => {
    close(out.monthly[0].enterpriseAccounts, 10);
  });
});

describe('platform priced per tenant', () => {
  const out = computeRevenueMotion(base({
    months: 2,
    platforms: [{ id: 'p', pricePerTenantMonthly: 100, startingAccounts: 10, startingTenantsPerAccount: 2, tenantsPerNewAccount: 1, newAccountsPerMonth: 1, monthlyTenantGrowth: 0.1, monthlyChurn: 0.1, channel: direct }],
  }));
  it('churn removes whole accounts with their tenants; growth adds tenants inside survivors', () => {
    // 20 tenants → churn 1 account (2 tenants) → 18 → +10% = 19.8 → +1 new account (1 tenant) = 20.8
    close(out.monthly[0].platformTenants, 20.8);
    close(out.monthly[0].platformAccounts, 10);
    close(out.monthly[0].lines['platform:p'].revenue, 2080);
    close(out.monthly[0].expansionMRR, 1.8 * 100);
    close(out.monthly[0].churnMRR, 200);
  });
});

describe('services capped by billable capacity', () => {
  const svc = (people: number) => computeRevenueMotion(base({
    months: 1,
    retainers: [{ id: 'r', annualPrice: 0, termMonths: 12, billing: 'monthly', startingClients: 12, newClientsPerMonth: 0, renewalRate: 1, includedHoursPerYear: 100, hoursUtilisation: 1, channel: direct }],
    services: [
      { id: 'ir', engagementsPerMonth: 2, hoursPerEngagement: 100, ratePerHour: 200, channel: direct },
      { id: 'adv', engagementsPerMonth: 2, hoursPerEngagement: 50, ratePerHour: 150, channel: direct },
    ],
    capacity: { billablePeople: people, hoursPerPersonMonthly: 100, targetUtilisation: 1 },
  }));
  it('retainer hours first, then lines in listed order; the rest is unserved', () => {
    const m = svc(3).monthly[0]; // 300 h: retainer 100, ir 200, adv 0
    close(m.retainerHours, 100);
    close(m.lines['service:ir'].revenue, 200 * 200);
    close(m.lines['service:adv'].revenue, 0);
    close(m.unservedHours, 100);
    close(m.utilisation, 1);
  });
  it('with enough people, all demand is served', () => {
    const m = svc(10).monthly[0];
    close(m.nonRecurringRevenue, 200 * 200 + 100 * 150);
    close(m.unservedHours, 0);
  });
  it('hires add capacity from their month', () => {
    const out = computeRevenueMotion(base({ months: 3, capacity: { billablePeople: 1, hiresByMonth: { '2030-02': 2 }, hoursPerPersonMonthly: 10, targetUtilisation: 1 } }));
    expect(out.monthly.map((m) => m.billablePeople)).toEqual([1, 3, 3]);
  });
});

describe('ARR and cash stay separate', () => {
  const out = computeRevenueMotion(base({
    months: 3,
    services: [{ id: 's', engagementsPerMonth: 1, hoursPerEngagement: 10, ratePerHour: 100, paymentLagMonths: 1, channel: direct }],
    capacity: { billablePeople: 1, hoursPerPersonMonthly: 100, targetUtilisation: 1 },
  }));
  it('non-recurring revenue never counts as MRR or ARR', () => {
    for (const m of out.monthly) { expect(m.arr).toBe(0); expect(m.mrr).toBe(0); close(m.nonRecurringRevenue, 1000); }
  });
  it('service cash lands after the payment lag', () => {
    expect(out.monthly.map((m) => m.cash)).toEqual([0, 1000, 1000]);
  });
});

describe('channel split', () => {
  it('splits each line direct/partner and charges the partner fee', () => {
    const out = computeRevenueMotion(base({
      months: 1,
      subscriptions: [{ id: 's', kind: 'enterprise', pricePerSeatMonthly: 100, startingAccounts: 10, seatsPerAccount: 1, newAccountsPerMonth: 0, monthlyChurn: 0, monthlySeatExpansion: 0, channel: { directShare: 0.6, partnerFeePct: 25 } }],
    }));
    const m = out.monthly[0];
    close(m.direct, 600);
    close(m.partner, 400);
    close(m.partnerFees, 100);
    close(m.partnerShareTTM, 0.4);
  });
});

describe('cross-sell', () => {
  const inputs = base({
    months: 6,
    retainers: [{ id: 'r', annualPrice: 12000, termMonths: 12, billing: 'monthly', startingClients: 0, newClientsPerMonth: 0, renewalRate: 1, includedHoursPerYear: 0, hoursUtilisation: 0, channel: direct }],
    platforms: [{ id: 'p', pricePerTenantMonthly: 100, startingAccounts: 0, startingTenantsPerAccount: 0, tenantsPerNewAccount: 1, newAccountsPerMonth: 0, monthlyTenantGrowth: 0, monthlyChurn: 0, channel: direct }],
    services: [{ id: 'ir', engagementsPerMonth: [10, 0], hoursPerEngagement: 10, ratePerHour: 100, channel: direct }],
    capacity: { billablePeople: 1, hoursPerPersonMonthly: 1000, targetUtilisation: 1 },
    crossSell: [
      { from: 'service:ir', to: 'retainer:r', rate: 0.2, lagMonths: 2 },
      { from: 'retainer:r', to: 'platform:p', rate: 0.5, lagMonths: 1 },
    ],
  });
  const out = computeRevenueMotion(inputs);
  it('served incidents convert to retainer clients after the lag, as new MRR', () => {
    close(out.monthly[1].retainerClients, 0);
    close(out.monthly[2].retainerClients, 2);
    close(out.monthly[2].newMRR, 2 * 1000);
  });
  it('retainer clients converting to the platform are expansion, not new logos, and are not double counted', () => {
    close(out.monthly[3].platformAccounts, 1);
    close(out.monthly[3].expansionMRR, 100);
    close(out.monthly[3].newMRR, 0);
    // distinct accounts: 2 retainer clients + 1 platform account - 1 counted twice = 2; all 2 hold 2+ lines
    close(out.monthly[3].multiLineAccounts, 2);
    close(out.monthly[3].multiLineShare, 1);
  });
  it('unserved engagements do not convert', () => {
    const capped = computeRevenueMotion({ ...inputs, capacity: { billablePeople: 1, hoursPerPersonMonthly: 50, targetUtilisation: 1 } });
    close(capped.monthly[2].retainerClients, 1); // only 5 of 10 incidents served
  });
});

describe('gates', () => {
  const inputs = base({
    months: 12,
    subscriptions: [{ id: 's', kind: 'enterprise', pricePerSeatMonthly: 100, startingAccounts: 10, seatsPerAccount: 1, newAccountsPerMonth: 0, monthlyChurn: 0, monthlySeatExpansion: 0, channel: direct }],
    gates: [
      { id: 'g1', month: '2030-03', metric: 'arr', op: '>=', target: 12000, ifMissed: 'act A' },
      { id: 'g2', month: '2030-06', metric: 'arr', op: '>=', target: 25000, ifMissed: 'act B' },
      { id: 'g3', month: '2031-06', metric: 'arr', op: '>=', target: 1, ifMissed: 'act C' },
    ],
  });
  it('checks plan values and actuals; a missed actual triggers the action', () => {
    const out = computeRevenueMotion(inputs, { '2030-03': { arr: 9000 } }, '2030-06');
    const [g1, g2, g3] = out.gates;
    expect(g1.planStatus).toBe('meets');
    expect(g1.actualStatus).toBe('miss');
    expect(g1.triggered).toBe(true);
    expect(g2.planStatus).toBe('misses');
    expect(g2.actualStatus).toBe('awaiting');
    expect(g3.planStatus).toBe('out-of-horizon');
    expect(g3.actualStatus).toBe('future');
  });
  it('can be re-checked later without re-running the model', () => {
    const out = computeRevenueMotion(inputs);
    const again = checkGates(out, inputs.gates, { '2030-03': { arr: 13000 } }, '2030-03');
    expect(again[0].actualStatus).toBe('pass');
    expect(again[0].triggered).toBe(false);
  });
});

describe('exit view', () => {
  const out = computeRevenueMotion(base({
    months: 24,
    subscriptions: [{ id: 's', kind: 'enterprise', pricePerSeatMonthly: 100, startingAccounts: 100, seatsPerAccount: 1, newAccountsPerMonth: 0, monthlyChurn: 0.01, monthlySeatExpansion: 0.02, channel: direct }],
    services: [{ id: 'x', engagementsPerMonth: 1, hoursPerEngagement: 10, ratePerHour: 1000, channel: direct }],
    capacity: { billablePeople: 1, hoursPerPersonMonthly: 100, targetUtilisation: 1 },
  }));
  it('reports retention, growth, recurring share and concentration', () => {
    const e = out.exit;
    expect(e.month).toBe('2031-12');
    expect(e.grr!).toBeLessThan(1);
    expect(e.nrr!).toBeGreaterThan(e.grr!);
    const last = out.monthly[23];
    close(e.recurringShareTTM, last.recurringRevenueTTM / last.revenueTTM);
    expect(e.concentrationSource).toBe('model-estimate');
    expect(e.topClientShare).toBeGreaterThan(0);
    expect(e.top5Share).toBeGreaterThanOrEqual(e.topClientShare);
  });
  it('GRR/NRR are null before twelve months of history', () => {
    expect(out.monthly[10].grr).toBeNull();
    expect(out.monthly[11].grr).not.toBeNull();
  });
  it('uses known top accounts when given', () => {
    const k = computeRevenueMotion(base({
      months: 12,
      subscriptions: [{ id: 's', kind: 'enterprise', pricePerSeatMonthly: 100, startingAccounts: 10, seatsPerAccount: 1, newAccountsPerMonth: 0, monthlyChurn: 0, monthlySeatExpansion: 0, channel: direct }],
      knownTopAccountsAnnual: [3000, 6000],
    }));
    expect(k.exit.concentrationSource).toBe('known');
    close(k.exit.topClientShare, 6000 / 12000);
    close(k.exit.top5Share, 9000 / 12000);
  });
});

describe('fictional sample and headless runner', () => {
  const root = resolve(__dirname, '../../..');
  const run = (...args: string[]) => execFileSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', 'scripts/run-motion.mjs', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  it('the sample shows ARR and cash separately, with non-recurring revenue outside ARR', () => {
    const out = JSON.parse(run('samples/motion-fictional.json', '--json'));
    for (const y of out.years) {
      expect(y.nonRecurringRevenue).toBeGreaterThan(0);
      expect(y.cash).not.toBe(y.revenue);
    }
    const last = out.monthly[out.monthly.length - 1];
    expect(last.arr).toBeCloseTo(last.recurringRevenue * 12, 6);
  });

  it('runs an inputs file kept outside the repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'motion-'));
    const f = join(dir, 'inputs.json');
    writeFileSync(f, readFileSync(join(root, 'samples/motion-fictional.json'), 'utf8'));
    expect(run(f)).toMatch(/Exit view at 2029-12/);
  });

  it('refuses an inputs file inside the repo outside samples/', () => {
    expect(() => run('package.json')).toThrow(/Refusing an inputs file inside the repository/);
  });
});
