// Revenue motion model: one block per line type, plus the cross-cutting rules.
// All inputs here are invented test numbers.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { computeRevenueMotion, checkGates, validateMotionInputs, monthLabel, midpoint } from '../motion';
import type { MotionInputs, RetainerTier, IndividualPlan, EnterprisePlan } from '../motion';

const root = resolve(__dirname, '../../..');
const sample = () => JSON.parse(readFileSync(join(root, 'samples/model-inputs.sample.json'), 'utf8')) as MotionInputs;
const schema = JSON.parse(readFileSync(join(root, 'schema/model-inputs.schema.json'), 'utf8'));
const validateSchema = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

const direct = { directShare: 1 };
const noCapacity = { billablePeople: 0, hoursPerPersonMonthly: 0, targetUtilisation: 0 };
const base = (over: Partial<MotionInputs> = {}): MotionInputs => ({
  reportingCurrency: 'EUR',
  inputCurrency: 'EUR',
  exchangeRate: { usdPerEur: 1.2 },
  planStartMonth: '2030-01',
  months: 24,
  retainers: [],
  individualPlans: [],
  enterprisePlans: [],
  platforms: [],
  partnerPrograms: [],
  services: { rates: { business: 100, afterHours: 150, advisory: 200 }, capacity: noCapacity, lines: [] },
  crossSell: [],
  gates: [],
  ...over,
});
const retainer = (over: Partial<RetainerTier> = {}): RetainerTier => ({
  id: 'r', annualPrice: 12000, termYears: 1, billing: 'monthly', startingClients: 0, newClientsPerMonth: 0,
  renewalRate: 1, includedHoursPerYear: 0, hoursUtilisation: 0, channel: direct, ...over,
});
const enterprise = (over: Partial<EnterprisePlan> = {}): EnterprisePlan => ({
  id: 'e', pricePerSeatMonthly: 100, startingAccounts: 10, startingSeatsPerAccount: 1, seatsPerNewAccount: 1,
  newAccountsPerMonth: 0, monthlyChurn: 0, monthlySeatExpansion: 0, channel: direct, ...over,
});
const close = (a: number, b: number, d = 6) => expect(a).toBeCloseTo(b, d);

describe('inputs format', () => {
  it('the made-up sample matches the JSON schema and the semantic checks', () => {
    expect(validateSchema(sample())).toBe(true);
    expect(validateMotionInputs(sample())).toEqual([]);
  });
  it('the schema rejects unknown fields and bad prices', () => {
    const bad = sample() as unknown as Record<string, any>;
    bad.retainers[0].annualPrice = { low: 1 };
    bad.mystery = 1;
    expect(validateSchema(bad)).toBe(false);
  });
  it('semantic checks catch what the schema cannot', () => {
    const errs = validateMotionInputs(base({
      retainers: [retainer({ termYears: 0.3, annualPrice: { low: 5, high: 1 } })],
      services: { rates: { business: 1, afterHours: 1, advisory: 1 }, capacity: noCapacity, lines: [{ id: 's', engagementsPerMonth: 1, hoursPerEngagement: 1, hoursMix: { business: 0.5, afterHours: 0.2, advisory: 0 }, channel: direct }] },
      crossSell: [{ from: 'retainer:r', to: 'platform:x', rate: 0.1, lagMonths: 0 }],
      gates: [{ id: 'g', month: '2030-01', line: 'retainer:r', metric: 'grr', op: '>=', target: 1, ifMissed: 'x' }],
    })).join('\n');
    expect(errs).toMatch(/termYears/);
    expect(errs).toMatch(/annualPrice must be/);
    expect(errs).toMatch(/hoursMix must sum to 1/);
    expect(errs).toMatch(/unknown line platform:x/);
    expect(errs).toMatch(/lagMonths/);
    expect(errs).toMatch(/line metric must be one of/);
    expect(() => computeRevenueMotion(base({ months: 0 }))).toThrow(/months/);
  });
  it('labels months across a year end', () => {
    expect(monthLabel('2030-11', 3)).toBe('2031-02');
  });
});

describe('price ranges and currency', () => {
  it('a range uses its midpoint', () => {
    expect(midpoint({ low: 1000, high: 3000 })).toBe(2000);
    const out = computeRevenueMotion(base({ months: 1, retainers: [retainer({ annualPrice: { low: 1000, high: 3000 }, startingClients: 1 })] }));
    close(out.monthly[0].arr, 2000);
  });
  it('converts each line to the reporting currency at the set rate', () => {
    const r = [retainer({ id: 'eur', annualPrice: 1200, startingClients: 1 }), retainer({ id: 'usd', currency: 'USD', annualPrice: 1200, startingClients: 1 })];
    const inUsd = computeRevenueMotion(base({ months: 1, reportingCurrency: 'USD', retainers: r }));
    close(inUsd.monthly[0].lines['retainer:eur'].mrr * 12, 1440);
    close(inUsd.monthly[0].lines['retainer:usd'].mrr * 12, 1200);
    const inEur = computeRevenueMotion(base({ months: 1, reportingCurrency: 'EUR', retainers: r }));
    close(inEur.monthly[0].lines['retainer:usd'].mrr * 12, 1000);
    expect(inUsd.reportingCurrency).toBe('USD');
  });
});

describe('retainers by tier', () => {
  const r = base({ retainers: [retainer({ billing: 'upfront', startingClients: 12, renewalRate: 0.5, includedHoursPerYear: 120, hoursUtilisation: 0.5 })] });
  const out = computeRevenueMotion(r);

  it('opening clients renew evenly across the term; (1 - renewal) leave at each term end', () => {
    close(out.opening.arr, 12 * 12000);
    close(out.monthly[0].retainerClients, 11.5);
    close(out.monthly[11].retainerClients, 6);
    close(out.monthly[12].retainerClients, 5.75); // the first cohort (0.5 left) renews again and halves
  });
  it('ARR is clients × price; upfront billing collects a full term at renewal', () => {
    close(out.monthly[0].arr, 11.5 * 12000);
    close(out.monthly[0].cash, 0.5 * 12000);
    close(out.monthly[0].revenue, 11.5 * 1000);
    close(out.monthly[0].churnMRR, 0.5 * 1000);
  });
  it('term is in years: a two-year term renews every 24 months', () => {
    const two = computeRevenueMotion(base({ months: 24, retainers: [retainer({ termYears: 2, startingClients: 24, renewalRate: 0 })] }));
    close(two.monthly[11].retainerClients, 12);
    close(two.monthly[23].retainerClients, 0);
  });
  it('included hours used load billable capacity', () => {
    close(out.monthly[0].retainerHours, 11.5 * 120 / 12 * 0.5);
  });
  it('monthly billing collects cash as recognised', () => {
    const m = computeRevenueMotion(base({ retainers: [retainer({ startingClients: 12, renewalRate: 0.5 })] }));
    for (const row of m.monthly) close(row.cash, row.revenue);
  });
});

describe('individual plans', () => {
  const plan = (over: Partial<IndividualPlan>): IndividualPlan => ({
    id: 'i', billing: 'monthly', price: 10, startingSubscribers: 0, newSubscribersPerMonth: [10, 0], monthlyChurn: 0, channel: direct, ...over,
  });
  it('monthly plan: churn each month', () => {
    const out = computeRevenueMotion(base({ months: 3, individualPlans: [plan({ startingSubscribers: 100, newSubscribersPerMonth: 0, monthlyChurn: 0.1 })] }));
    close(out.monthly[0].individualSubscribers, 90);
    close(out.monthly[2].individualSubscribers, 72.9);
    close(out.monthly[0].churnMRR, 100);
  });
  it('monthly plan: first-year price steps up to the regular price after 12 months (expansion)', () => {
    const out = computeRevenueMotion(base({ months: 13, individualPlans: [plan({ firstYearPrice: 5 })] }));
    close(out.monthly[11].revenue, 50);
    close(out.monthly[12].revenue, 100);
    close(out.monthly[12].expansionMRR, 50);
  });
  it('yearly plan: paid upfront, renews at each anniversary at the regular price', () => {
    const out = computeRevenueMotion(base({ months: 13, individualPlans: [plan({ billing: 'yearly', price: 120, firstYearPrice: 60, monthlyChurn: undefined, renewalRate: 0.5 })] }));
    close(out.monthly[0].revenue, 50);
    close(out.monthly[0].cash, 600);
    close(out.monthly[1].cash, 0);
    close(out.monthly[12].individualSubscribers, 5);
    close(out.monthly[12].churnMRR, 25);
    close(out.monthly[12].expansionMRR, 25);
    close(out.monthly[12].cash, 5 * 120);
  });
  it('individual subscribers are not client accounts', () => {
    const out = computeRevenueMotion(base({ months: 1, individualPlans: [plan({ startingSubscribers: 50 })] }));
    close(out.monthly[0].largestClientShareOfARR, 0);
  });
});

describe('enterprise plans per seat with volume discounts', () => {
  const tiers = [{ minSeats: 10, discountPct: 10 }, { minSeats: 25, discountPct: 20 }];
  it('each account is priced at the tier its seat count reaches', () => {
    const out = computeRevenueMotion(base({ months: 1, enterprisePlans: [enterprise({ pricePerSeatMonthly: 10, volumeDiscounts: tiers, startingAccounts: 2, startingSeatsPerAccount: 8, seatsPerNewAccount: 30, newAccountsPerMonth: [1, 0] })] }));
    close(out.monthly[0].lines['enterprise:e'].revenue, 2 * 8 * 10 + 30 * 10 * 0.8);
    close(out.monthly[0].enterpriseSeats, 46);
  });
  it('seat expansion is expansion MRR, and crossing a tier applies the discount', () => {
    const out = computeRevenueMotion(base({ months: 1, enterprisePlans: [enterprise({ pricePerSeatMonthly: 10, volumeDiscounts: tiers, startingAccounts: 1, startingSeatsPerAccount: 8, monthlySeatExpansion: 0.25 })] }));
    close(out.monthly[0].revenue, 10 * 10 * 0.9);
    close(out.monthly[0].expansionMRR, 10);
  });
  it('account churn per segment', () => {
    const out = computeRevenueMotion(base({ months: 1, enterprisePlans: [enterprise({ monthlyChurn: 0.1 })] }));
    close(out.monthly[0].enterpriseAccounts, 9);
    close(out.monthly[0].churnMRR, 100);
  });
});

describe('platform priced per tenant', () => {
  it('churn removes whole accounts with their tenants; growth adds tenants inside survivors', () => {
    const out = computeRevenueMotion(base({
      months: 2,
      platforms: [{ id: 'p', pricePerTenantMonthly: 100, startingAccounts: 10, startingTenantsPerAccount: 2, tenantsPerNewAccount: 1, newAccountsPerMonth: [1, 0], monthlyTenantGrowth: 0.1, monthlyChurn: 0.1, channel: direct }],
    }));
    close(out.monthly[0].platformTenants, 20.8);
    close(out.monthly[0].platformAccounts, 10);
    close(out.monthly[0].lines['platform:p'].revenue, 2080);
    close(out.monthly[0].expansionMRR, 180);
    close(out.monthly[0].churnMRR, 200);
    close(out.monthly[0].newMRR, 100);
  });
});

describe('partner program', () => {
  const prog = (recurring: boolean) => base({
    months: 1,
    partnerPrograms: [{ id: 'pp', annualProgramFee: 6000, annualFeePerNamedClient: 1200, namedClientsPerPartner: 2, startingPartners: 12, newPartnersPerMonth: 0, renewalRate: 1, billing: 'monthly', recurring }],
  });
  it('is priced as a program fee plus a fee per named client', () => {
    const m = computeRevenueMotion(prog(true)).monthly[0];
    close(m.lines['partner:pp'].revenue, 12 * (6000 + 2 * 1200) / 12);
    close(m.arr, 12 * 8400);
    close(m.partners, 12);
    close(m.partner, m.revenue); // all partner channel
  });
  it('when flagged non-recurring it counts as cash, not ARR', () => {
    const m = computeRevenueMotion(prog(false)).monthly[0];
    expect(m.arr).toBe(0);
    close(m.nonRecurringRevenue, 8400);
    close(m.cash, 8400);
  });
});

describe('services capped by billable capacity', () => {
  const svc = (people: number) => computeRevenueMotion(base({
    months: 1,
    retainers: [retainer({ annualPrice: 0, startingClients: 12, includedHoursPerYear: 100, hoursUtilisation: 1 })],
    services: {
      rates: { business: 100, afterHours: 150, advisory: 200 },
      capacity: { billablePeople: people, hoursPerPersonMonthly: 100, targetUtilisation: 1 },
      lines: [
        { id: 'ir', engagementsPerMonth: 2, hoursPerEngagement: 100, hoursMix: { business: 0.5, afterHours: 0.5, advisory: 0 }, channel: direct },
        { id: 'adv', engagementsPerMonth: 2, hoursPerEngagement: 50, hoursMix: { business: 0, afterHours: 0, advisory: 1 }, channel: direct },
      ],
    },
  }));
  it('bills each line at its mix of business, after-hours and advisory rates', () => {
    const m = svc(10).monthly[0];
    close(m.lines['service:ir'].revenue, 200 * 125);
    close(m.lines['service:adv'].revenue, 100 * 200);
  });
  it('retainer hours first, then lines in listed order; the rest is unserved and earns nothing', () => {
    const m = svc(3).monthly[0]; // 300 h: retainer 100, ir 200, adv 0
    close(m.retainerHours, 100);
    close(m.lines['service:ir'].servedHours!, 200);
    close(m.lines['service:adv'].revenue, 0);
    close(m.unservedHours, 100);
    close(m.utilisation, 1);
  });
  it('a per-engagement price bills engagements served × price (range midpoint, own currency); its hours still use capacity', () => {
    const run = (people: number) => computeRevenueMotion(base({
      months: 1,
      reportingCurrency: 'USD',
      services: {
        rates: { business: 100, afterHours: 150, advisory: 200 },
        capacity: { billablePeople: people, hoursPerPersonMonthly: 100, targetUtilisation: 1 },
        lines: [
          { id: 'fixed', engagementsPerMonth: 4, hoursPerEngagement: 50, hoursMix: { business: 1, afterHours: 0, advisory: 0 }, pricePerEngagement: { low: 8000, high: 12000 }, currency: 'EUR', channel: direct },
          { id: 'hourly', engagementsPerMonth: 1, hoursPerEngagement: 100, hoursMix: { business: 1, afterHours: 0, advisory: 0 }, channel: direct },
        ],
      },
    })).monthly[0];
    const full = run(10);
    close(full.lines['service:fixed'].revenue, 4 * 10000 * 1.2); // EUR midpoint → USD at 1.2
    close(full.lines['service:fixed'].servedHours!, 200);
    close(full.lines['service:hourly'].revenue, 100 * 100 * 1.2); // hourly rates are in inputCurrency (EUR)
    const capped = run(1); // 100 h: the fixed line takes all of it, 2 engagements served
    close(capped.lines['service:fixed'].units, 2);
    close(capped.lines['service:fixed'].revenue, 2 * 12000);
    close(capped.lines['service:hourly'].revenue, 0);
    expect(validateMotionInputs(base({ services: { rates: { business: 1, afterHours: 1, advisory: 1 }, capacity: noCapacity, lines: [{ id: 'x', engagementsPerMonth: 1, hoursPerEngagement: 1, hoursMix: { business: 1, afterHours: 0, advisory: 0 }, pricePerEngagement: { low: 5, high: 1 }, channel: direct }] } })).join()).toMatch(/pricePerEngagement/);
  });
  it('hires add capacity from their month', () => {
    const out = computeRevenueMotion(base({ months: 3, services: { rates: { business: 1, afterHours: 1, advisory: 1 }, capacity: { billablePeople: 1, hiresByMonth: { '2030-02': 2 }, hoursPerPersonMonthly: 10, targetUtilisation: 1 }, lines: [] } }));
    expect(out.monthly.map((m) => m.billablePeople)).toEqual([1, 3, 3]);
  });
});

describe('ARR and cash are reported separately', () => {
  const out = computeRevenueMotion(base({
    months: 3,
    services: { rates: { business: 100, afterHours: 100, advisory: 100 }, capacity: { billablePeople: 1, hoursPerPersonMonthly: 100, targetUtilisation: 1 }, lines: [{ id: 's', engagementsPerMonth: 1, hoursPerEngagement: 10, hoursMix: { business: 1, afterHours: 0, advisory: 0 }, paymentLagMonths: 1, channel: direct }] },
  }));
  it('non-recurring revenue never counts as MRR or ARR', () => {
    for (const m of out.monthly) { expect(m.arr).toBe(0); close(m.nonRecurringRevenue, 1000); }
  });
  it('service cash lands after the payment lag', () => {
    expect(out.monthly.map((m) => m.cash)).toEqual([0, 1000, 1000]);
  });
});

describe('channel split', () => {
  it('splits each line direct/partner and charges the partner fee', () => {
    const m = computeRevenueMotion(base({ months: 1, enterprisePlans: [enterprise({ channel: { directShare: 0.6, partnerFeePct: 25 } })] })).monthly[0];
    close(m.direct, 600);
    close(m.partner, 400);
    close(m.partnerFees, 100);
    close(m.partnerShareTTM, 0.4);
  });
});

describe('cross-sell', () => {
  const inputs = base({
    months: 6,
    retainers: [retainer()],
    platforms: [{ id: 'p', pricePerTenantMonthly: 100, startingAccounts: 0, startingTenantsPerAccount: 0, tenantsPerNewAccount: 1, newAccountsPerMonth: 0, monthlyTenantGrowth: 0, monthlyChurn: 0, channel: direct }],
    services: { rates: { business: 100, afterHours: 100, advisory: 100 }, capacity: { billablePeople: 1, hoursPerPersonMonthly: 1000, targetUtilisation: 1 }, lines: [{ id: 'ir', engagementsPerMonth: [10, 0], hoursPerEngagement: 10, hoursMix: { business: 1, afterHours: 0, advisory: 0 }, channel: direct }] },
    crossSell: [
      { from: 'service:ir', to: 'retainer:r', rate: 0.2, lagMonths: 2 },
      { from: 'retainer:r', to: 'platform:p', rate: 0.5, lagMonths: 1 },
    ],
  });
  const out = computeRevenueMotion(inputs);
  it('served incident clients convert to retainer clients after the lag, as new MRR', () => {
    close(out.monthly[1].retainerClients, 0);
    close(out.monthly[2].retainerClients, 2);
    close(out.monthly[2].newMRR, 2000);
  });
  it('retainer clients buying the platform are expansion, not new logos, and are not double counted', () => {
    close(out.monthly[3].platformAccounts, 1);
    close(out.monthly[3].expansionMRR, 100);
    close(out.monthly[3].newMRR, 0);
    close(out.monthly[3].multiLineAccounts, 2);
    close(out.monthly[3].multiLineShare, 1);
  });
  it('unserved engagements do not convert', () => {
    const capped = computeRevenueMotion({ ...inputs, services: { ...inputs.services, capacity: { billablePeople: 1, hoursPerPersonMonthly: 50, targetUtilisation: 1 } } });
    close(capped.monthly[2].retainerClients, 1);
  });
});

describe('gates', () => {
  const inputs = base({
    months: 12,
    retainers: [retainer({ startingClients: 3 })],
    enterprisePlans: [enterprise()],
    gates: [
      { id: 'g1', month: '2030-03', metric: 'arr', op: '>=', target: 40000, ifMissed: 'act A' },
      { id: 'g2', month: '2030-06', metric: 'arr', op: '>=', target: 99999, ifMissed: 'act B' },
      { id: 'g3', month: '2031-06', metric: 'arr', op: '>=', target: 1, ifMissed: 'act C' },
      { id: 'g4', month: '2030-03', line: 'retainer:r', metric: 'units', op: '>=', target: 3, ifMissed: 'act D' },
      { id: 'g5', month: '2030-03', line: 'retainer:r', metric: 'revenueTTM', op: '>=', target: 9000, ifMissed: 'act E' },
    ],
  });
  it('checks plan values and actuals, for the business and per line; a missed actual triggers the action', () => {
    const out = computeRevenueMotion(inputs, { '2030-03': { arr: 31000, 'retainer:r.units': 2 } }, '2030-06');
    const [g1, g2, g3, g4, g5] = out.gates;
    expect(g1.planValue).toBeCloseTo(36000 + 12000, 6);
    expect(g1.planStatus).toBe('meets');
    expect(g1.actualStatus).toBe('miss');
    expect(g1.triggered).toBe(true);
    expect(g2.planStatus).toBe('misses');
    expect(g2.actualStatus).toBe('awaiting');
    expect(g3.planStatus).toBe('out-of-horizon');
    expect(g3.actualStatus).toBe('future');
    expect(g4.planValue).toBe(3);
    expect(g4.triggered).toBe(true);
    expect(g5.planValue).toBeCloseTo(9000, 6);
    expect(g5.planStatus).toBe('meets');
  });
  it('can be re-checked later without re-running the model', () => {
    const out = computeRevenueMotion(inputs);
    const again = checkGates(out, inputs.gates, { '2030-03': { arr: 50000 } }, '2030-03');
    expect(again[0].actualStatus).toBe('pass');
    expect(again[0].triggered).toBe(false);
  });
});

describe('exit view', () => {
  const out = computeRevenueMotion(base({
    months: 24,
    enterprisePlans: [enterprise({ startingAccounts: 100, monthlyChurn: 0.01, monthlySeatExpansion: 0.02 })],
    services: { rates: { business: 1000, afterHours: 1000, advisory: 1000 }, capacity: { billablePeople: 1, hoursPerPersonMonthly: 100, targetUtilisation: 1 }, lines: [{ id: 'x', engagementsPerMonth: 1, hoursPerEngagement: 10, hoursMix: { business: 1, afterHours: 0, advisory: 0 }, channel: direct }] },
  }));
  it('reports gross and net retention, ARR growth and recurring share of total revenue', () => {
    const e = out.exit;
    expect(e.month).toBe('2031-12');
    expect(e.grr!).toBeLessThan(1);
    expect(e.nrr!).toBeGreaterThan(e.grr!);
    expect(e.arrGrowth).not.toBeNull();
    const last = out.monthly[23];
    close(e.recurringShareTTM, last.recurringRevenueTTM / last.revenueTTM);
  });
  it('GRR/NRR are null before twelve months of history', () => {
    expect(out.monthly[10].grr).toBeNull();
    expect(out.monthly[11].grr).not.toBeNull();
  });
  it("largest client's share of ARR, from the model", () => {
    const k = computeRevenueMotion(base({ months: 1, retainers: [retainer({ annualPrice: 120000, startingClients: 1 })], enterprisePlans: [enterprise()] }));
    close(k.exit.largestClientShareOfARR, 120000 / 132000);
    close(k.exit.top5ShareOfARR, (120000 + 4 * 1200) / 132000);
    expect(k.exit.concentrationSource).toBe('model-estimate');
  });
  it('uses known largest accounts when given', () => {
    const k = computeRevenueMotion(base({ months: 1, enterprisePlans: [enterprise()], knownLargestAccountsARR: [3000, { low: 5000, high: 7000 }] }));
    expect(k.exit.concentrationSource).toBe('known');
    close(k.exit.largestClientShareOfARR, 6000 / 12000);
    close(k.exit.top5ShareOfARR, 9000 / 12000);
  });
});

describe('made-up sample and headless runner', () => {
  const run = (...args: string[]) => execFileSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', 'scripts/run-model.mjs', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  it('the sample shows ARR and cash separately, with non-recurring revenue outside ARR', () => {
    const out = JSON.parse(run('samples/model-inputs.sample.json', '--json'));
    for (const y of out.years) {
      expect(y.nonRecurringRevenue).toBeGreaterThan(0);
      expect(y.cash).not.toBe(y.revenue);
    }
    const last = out.monthly[out.monthly.length - 1];
    expect(last.arr).toBeCloseTo(last.recurringRevenue * 12, 6);
    const text = run('samples/model-inputs.sample.json');
    expect(text).toMatch(/Exit ARR/);
    expect(text).toMatch(/Cash collected/);
    expect(text).toMatch(/Gates/);
    expect(text).toMatch(/Exit view at 2029-12/);
  });

  it('runs an inputs file kept outside the repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'model-'));
    const f = join(dir, 'inputs.json');
    writeFileSync(f, readFileSync(join(root, 'samples/model-inputs.sample.json'), 'utf8'));
    expect(run(f)).toMatch(/Exit view at 2029-12/);
  });

  it('refuses an inputs file inside the repo outside samples/', () => {
    expect(() => run('package.json')).toThrow(/Refusing an inputs file inside the repository/);
  });

  it('rejects inputs that do not match the schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'model-'));
    const f = join(dir, 'bad.json');
    writeFileSync(f, JSON.stringify({ ...sample(), months: 'twelve' }));
    expect(() => run(f)).toThrow(/do not match schema/);
  });
});
