// ─────────────────────────────────────────────────────────────────────────────
// OpptyCon engine — REVENUE MOTION model (services + recurring)
//
// `computeModel` (core.ts) models ONE SaaS ARR line. Many security businesses do
// not look like that: they sell retainers, subscriptions, a platform priced per
// tenant AND billable services, through direct and partner channels, with clients
// moving from one line to another. This module models that motion.
//
// It is deliberately SEPARATE from computeModel: the golden tests pin core.ts
// byte-for-byte and nothing here touches it.
//
// Pure + deterministic. No I/O, no clock, no imports with runtime effect. The UI,
// the headless runner (scripts/run-motion.mjs) and the tests all call the same
// `computeRevenueMotion(inputs)`.
//
// Core rules
//   • A line is RECURRING (retainer, subscription, platform) or NON-RECURRING
//     (services). Non-recurring revenue counts as revenue and cash. It NEVER
//     counts as MRR/ARR.
//   • Recognised revenue and cash are separate series. Upfront-billed retainers
//     collect a full term at signature and at each renewal; services may be
//     collected with a lag.
//   • Billable capacity caps services revenue. Contracted retainer hours are
//     served first; non-recurring demand is served in the order the lines are
//     listed. Unserved demand is reported, never silently booked.
//   • Counts are kept fractional (expected values), not rounded.
//
// Monthly series inputs (`Series`) take a single number (every month) or an
// array per month; an array shorter than the horizon repeats its last value.
// ─────────────────────────────────────────────────────────────────────────────

export type Series = number | number[];
export type Billing = 'upfront' | 'monthly';

/** Direct vs partner split for one line. `partnerFeePct` is the share of partner-sourced revenue paid to the partner. */
export interface ChannelSplit {
  directShare: number; // 0–1
  partnerFeePct?: number; // 0–100
}

export interface RetainerTier {
  id: string;
  annualPrice: number;
  termMonths: number;
  billing: Billing;
  /** Clients active at plan start. Their renewal dates are spread evenly across one term. */
  startingClients: number;
  newClientsPerMonth: Series;
  /** Share of clients that renew at each term end (0–1). */
  renewalRate: number;
  includedHoursPerYear: number;
  /** Share of included hours clients actually use (0–1). Used hours load billable capacity. */
  hoursUtilisation: number;
  channel: ChannelSplit;
}

export interface SubscriptionSegment {
  id: string;
  /** `individual` accounts are people, not organisations: they are not counted as accounts for cross-sell share or concentration. */
  kind: 'individual' | 'enterprise';
  pricePerSeatMonthly: number;
  startingAccounts: number;
  seatsPerAccount: number;
  newAccountsPerMonth: Series;
  monthlyChurn: number; // share of accounts lost per month (0–1)
  monthlySeatExpansion: number; // seat growth inside surviving accounts per month (0–1)
  channel: ChannelSplit;
}

export interface PlatformLine {
  id: string;
  pricePerTenantMonthly: number;
  startingAccounts: number;
  startingTenantsPerAccount: number;
  tenantsPerNewAccount: number;
  newAccountsPerMonth: Series;
  /** Tenant growth inside surviving accounts per month (0–1). */
  monthlyTenantGrowth: number;
  monthlyChurn: number; // share of accounts lost per month (0–1)
  channel: ChannelSplit;
}

export interface ServiceLine {
  id: string;
  engagementsPerMonth: Series;
  hoursPerEngagement: number;
  ratePerHour: number;
  /** Months between delivery and cash. Default 0. Cash that lands after the horizon is not counted. */
  paymentLagMonths?: number;
  channel: ChannelSplit;
}

export interface ServicesCapacity {
  billablePeople: number;
  /** Hires by month, keyed 'YYYY-MM'. Negative values are departures. */
  hiresByMonth?: Record<string, number>;
  hoursPerPersonMonthly: number;
  /** Share of a person's hours that can be billed (0–1). */
  targetUtilisation: number;
  loadedCostPerPersonMonthly?: number;
}

/**
 * Conversion from one line to another. `from`/`to` are line refs:
 * 'retainer:<id>' | 'subscription:<id>' | 'platform:<id>' | 'service:<id>'.
 * Source units: new clients (retainer), new accounts (subscription, platform), served engagements (service).
 * The converted units arrive in the target line `lagMonths` later (minimum 1) as new clients / accounts / engagements.
 */
export interface CrossSellRule {
  from: string;
  to: string;
  rate: number; // 0–1
  lagMonths: number;
}

export type GateMetric =
  | 'mrr' | 'arr' | 'revenueTTM' | 'recurringRevenueTTM' | 'nonRecurringRevenueTTM' | 'cashTTM'
  | 'recurringShareTTM' | 'grr' | 'nrr' | 'arrGrowth' | 'retainerClients' | 'enterpriseAccounts'
  | 'platformTenants' | 'multiLineShare' | 'utilisation' | 'unservedHours' | 'partnerShareTTM';

export interface Gate {
  id: string;
  month: string; // 'YYYY-MM'
  metric: GateMetric;
  op: '>=' | '<=';
  target: number;
  ifMissed: string;
}

export interface MotionInputs {
  label?: string;
  currency: string;
  planStartMonth: string; // 'YYYY-MM'
  months: number;
  retainers: RetainerTier[];
  subscriptions: SubscriptionSegment[];
  platforms: PlatformLine[];
  services: ServiceLine[];
  capacity: ServicesCapacity;
  crossSell: CrossSellRule[];
  /** Accounts already holding two or more lines at plan start. */
  startingMultiLineAccounts?: number;
  gates: Gate[];
  /** Annual revenue of the largest known accounts, largest first. When given, the exit view uses these instead of the model estimate. */
  knownTopAccountsAnnual?: number[];
}

/** Actual values per month, keyed 'YYYY-MM', for checking gates. */
export type MotionActuals = Record<string, Partial<Record<GateMetric, number>>>;

export type LineKind = 'retainer' | 'subscription' | 'platform' | 'service';

export interface LineMonth {
  ref: string;
  kind: LineKind;
  recurring: boolean;
  revenue: number;
  cash: number;
  direct: number;
  partner: number;
  partnerFees: number;
  /** Clients (retainer), accounts (subscription, platform) or served engagements (service). */
  units: number;
  /** Seats (subscription) or tenants (platform). */
  subUnits?: number;
  /** Services only. */
  demandHours?: number;
  servedHours?: number;
}

export interface MotionMonth {
  index: number;
  month: string;
  lines: Record<string, LineMonth>;
  recurringRevenue: number;
  nonRecurringRevenue: number;
  revenue: number;
  cash: number;
  mrr: number;
  arr: number;
  newMRR: number;
  expansionMRR: number;
  churnMRR: number;
  direct: number;
  partner: number;
  partnerFees: number;
  billablePeople: number;
  availableHours: number;
  retainerHours: number;
  retainerHoursShortfall: number;
  serviceDemandHours: number;
  servedHours: number;
  unservedHours: number;
  /** Served hours (retainer + services) over all hours of billable people. */
  utilisation: number;
  deliveryCost: number;
  retainerClients: number;
  enterpriseAccounts: number;
  platformAccounts: number;
  platformTenants: number;
  multiLineAccounts: number;
  multiLineShare: number;
  ttmMonths: number;
  revenueTTM: number;
  recurringRevenueTTM: number;
  nonRecurringRevenueTTM: number;
  cashTTM: number;
  recurringShareTTM: number;
  partnerShareTTM: number;
  /** Trailing-12-month retention on recurring MRR. null until 12 months of history exist. */
  grr: number | null;
  nrr: number | null;
  arrGrowth: number | null;
}

export interface MotionYear {
  year: number;
  months: number;
  recurringRevenue: number;
  nonRecurringRevenue: number;
  revenue: number;
  cash: number;
  exitARR: number;
  partnerFees: number;
  deliveryCost: number;
  byLine: Record<string, number>;
}

export interface ExitView {
  month: string;
  arr: number;
  revenueTTM: number;
  cashTTM: number;
  recurringShareTTM: number;
  grr: number | null;
  nrr: number | null;
  arrGrowth: number | null;
  topClientShare: number;
  top5Share: number;
  concentrationSource: 'known' | 'model-estimate';
  concentrationNote: string;
  multiLineShare: number;
}

export interface GateResult {
  id: string;
  month: string;
  metric: GateMetric;
  op: '>=' | '<=';
  target: number;
  ifMissed: string;
  planValue: number | null;
  planStatus: 'meets' | 'misses' | 'out-of-horizon';
  actualValue: number | null;
  actualStatus: 'pass' | 'miss' | 'awaiting' | 'future';
  /** True when an actual missed the gate: the `ifMissed` action is due. */
  triggered: boolean;
}

export interface MotionResult {
  currency: string;
  label?: string;
  monthly: MotionMonth[];
  years: MotionYear[];
  exit: ExitView;
  gates: GateResult[];
  opening: { mrr: number; arr: number };
}

// ── helpers ──────────────────────────────────────────────────────────────────

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function monthLabel(start: string, offset: number): string {
  const [y, m] = start.split('-').map(Number);
  const t = y * 12 + (m - 1) + offset;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  return `${yy}-${String(mm).padStart(2, '0')}`;
}

function at(s: Series, m: number): number {
  if (!Array.isArray(s)) return s;
  if (s.length === 0) return 0;
  return s[Math.min(m, s.length - 1)];
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

export function lineRefs(inputs: MotionInputs): string[] {
  return [
    ...inputs.retainers.map((r) => `retainer:${r.id}`),
    ...inputs.subscriptions.map((s) => `subscription:${s.id}`),
    ...inputs.platforms.map((p) => `platform:${p.id}`),
    ...inputs.services.map((s) => `service:${s.id}`),
  ];
}

/** Returns a list of problems; empty means the inputs are usable. */
export function validateMotionInputs(inputs: MotionInputs): string[] {
  const errs: string[] = [];
  const share = (v: number, where: string) => {
    if (typeof v !== 'number' || !(v >= 0 && v <= 1)) errs.push(`${where} must be between 0 and 1 (got ${v})`);
  };
  const nonNeg = (v: number, where: string) => {
    if (typeof v !== 'number' || !(v >= 0)) errs.push(`${where} must be a number >= 0 (got ${v})`);
  };
  if (!MONTH_RE.test(String(inputs.planStartMonth))) errs.push(`planStartMonth must be 'YYYY-MM' (got ${inputs.planStartMonth})`);
  if (!Number.isInteger(inputs.months) || inputs.months < 1) errs.push(`months must be a whole number >= 1 (got ${inputs.months})`);
  for (const k of ['retainers', 'subscriptions', 'platforms', 'services', 'crossSell', 'gates'] as const) {
    if (!Array.isArray(inputs[k])) errs.push(`${k} must be an array`);
  }
  if (errs.length) return errs;

  const seen = new Set<string>();
  for (const ref of lineRefs(inputs)) {
    if (seen.has(ref)) errs.push(`duplicate line id: ${ref}`);
    seen.add(ref);
  }
  const ch = (c: ChannelSplit, where: string) => {
    if (!c) { errs.push(`${where}.channel is required`); return; }
    share(c.directShare, `${where}.channel.directShare`);
    if (c.partnerFeePct !== undefined && !(c.partnerFeePct >= 0 && c.partnerFeePct <= 100)) errs.push(`${where}.channel.partnerFeePct must be 0–100`);
  };
  for (const r of inputs.retainers) {
    const w = `retainer:${r.id}`;
    nonNeg(r.annualPrice, `${w}.annualPrice`);
    if (!Number.isInteger(r.termMonths) || r.termMonths < 1) errs.push(`${w}.termMonths must be a whole number >= 1`);
    if (r.billing !== 'upfront' && r.billing !== 'monthly') errs.push(`${w}.billing must be 'upfront' or 'monthly'`);
    nonNeg(r.startingClients, `${w}.startingClients`);
    share(r.renewalRate, `${w}.renewalRate`);
    nonNeg(r.includedHoursPerYear, `${w}.includedHoursPerYear`);
    share(r.hoursUtilisation, `${w}.hoursUtilisation`);
    ch(r.channel, w);
  }
  for (const s of inputs.subscriptions) {
    const w = `subscription:${s.id}`;
    if (s.kind !== 'individual' && s.kind !== 'enterprise') errs.push(`${w}.kind must be 'individual' or 'enterprise'`);
    nonNeg(s.pricePerSeatMonthly, `${w}.pricePerSeatMonthly`);
    nonNeg(s.startingAccounts, `${w}.startingAccounts`);
    if (!(s.seatsPerAccount > 0)) errs.push(`${w}.seatsPerAccount must be > 0`);
    share(s.monthlyChurn, `${w}.monthlyChurn`);
    nonNeg(s.monthlySeatExpansion, `${w}.monthlySeatExpansion`);
    ch(s.channel, w);
  }
  for (const p of inputs.platforms) {
    const w = `platform:${p.id}`;
    nonNeg(p.pricePerTenantMonthly, `${w}.pricePerTenantMonthly`);
    nonNeg(p.startingAccounts, `${w}.startingAccounts`);
    nonNeg(p.startingTenantsPerAccount, `${w}.startingTenantsPerAccount`);
    nonNeg(p.tenantsPerNewAccount, `${w}.tenantsPerNewAccount`);
    nonNeg(p.monthlyTenantGrowth, `${w}.monthlyTenantGrowth`);
    share(p.monthlyChurn, `${w}.monthlyChurn`);
    ch(p.channel, w);
  }
  for (const s of inputs.services) {
    const w = `service:${s.id}`;
    if (!(s.hoursPerEngagement > 0)) errs.push(`${w}.hoursPerEngagement must be > 0`);
    nonNeg(s.ratePerHour, `${w}.ratePerHour`);
    if (s.paymentLagMonths !== undefined && !(Number.isInteger(s.paymentLagMonths) && s.paymentLagMonths >= 0)) errs.push(`${w}.paymentLagMonths must be a whole number >= 0`);
    ch(s.channel, w);
  }
  const c = inputs.capacity;
  if (!c) errs.push('capacity is required');
  else {
    nonNeg(c.billablePeople, 'capacity.billablePeople');
    nonNeg(c.hoursPerPersonMonthly, 'capacity.hoursPerPersonMonthly');
    share(c.targetUtilisation, 'capacity.targetUtilisation');
    for (const k of Object.keys(c.hiresByMonth || {})) if (!MONTH_RE.test(k)) errs.push(`capacity.hiresByMonth key must be 'YYYY-MM' (got ${k})`);
  }
  for (const [i, x] of inputs.crossSell.entries()) {
    if (!seen.has(x.from)) errs.push(`crossSell[${i}].from: unknown line ${x.from}`);
    if (!seen.has(x.to)) errs.push(`crossSell[${i}].to: unknown line ${x.to}`);
    if (x.from === x.to) errs.push(`crossSell[${i}]: from and to are the same line`);
    share(x.rate, `crossSell[${i}].rate`);
    if (!Number.isInteger(x.lagMonths) || x.lagMonths < 1) errs.push(`crossSell[${i}].lagMonths must be a whole number >= 1`);
  }
  for (const g of inputs.gates) {
    if (!MONTH_RE.test(String(g.month))) errs.push(`gate ${g.id}: month must be 'YYYY-MM'`);
    if (g.op !== '>=' && g.op !== '<=') errs.push(`gate ${g.id}: op must be '>=' or '<='`);
    if (!g.ifMissed) errs.push(`gate ${g.id}: ifMissed action is required`);
  }
  return errs;
}

// ── the model ────────────────────────────────────────────────────────────────

interface Arrival { total: number; fromRecurring: number }
const AGG = '__aggregate__';

export function computeRevenueMotion(inputs: MotionInputs, actuals: MotionActuals = {}, asOfMonth?: string): MotionResult {
  const errs = validateMotionInputs(inputs);
  if (errs.length) throw new Error(`Invalid motion inputs:\n- ${errs.join('\n- ')}`);

  const N = inputs.months;
  const labels = Array.from({ length: N }, (_, m) => monthLabel(inputs.planStartMonth, m));
  const kindOf = (ref: string) => ref.split(':')[0] as LineKind;
  const isRecurringRef = (ref: string) => kindOf(ref) !== 'service';
  const subById = new Map(inputs.subscriptions.map((s) => [`subscription:${s.id}`, s]));
  const isAccountRef = (ref: string) => {
    const k = kindOf(ref);
    if (k === 'retainer' || k === 'platform') return true;
    if (k === 'subscription') return subById.get(ref)!.kind === 'enterprise';
    return false;
  };

  // Cross-sell arrivals, by target ref and month.
  const arrivals = new Map<string, Arrival[]>();
  for (const ref of lineRefs(inputs)) arrivals.set(ref, Array.from({ length: N }, () => ({ total: 0, fromRecurring: 0 })));
  // Multi-line account pools, keyed by the account-side line whose survival they follow.
  const pools = new Map<string, number>();
  let startingPool = inputs.startingMultiLineAccounts || 0;
  // Double counting: a client converting between two account lines is counted in both line totals.
  const dupPools = new Map<string, number>();

  // ── opening state ──
  const ret = inputs.retainers.map((r) => ({
    r,
    ref: `retainer:${r.id}`,
    cohorts: Array.from({ length: r.termMonths }, (_, k) => ({ start: -k, count: r.startingClients / r.termMonths })),
  }));
  const subs = inputs.subscriptions.map((s) => ({ s, ref: `subscription:${s.id}`, accounts: s.startingAccounts, seats: s.startingAccounts * s.seatsPerAccount }));
  const plats = inputs.platforms.map((p) => ({ p, ref: `platform:${p.id}`, accounts: p.startingAccounts, tenants: p.startingAccounts * p.startingTenantsPerAccount }));

  const openingMRR =
    sum(ret.map((x) => x.r.startingClients * x.r.annualPrice / 12)) +
    sum(subs.map((x) => x.seats * x.s.pricePerSeatMonthly)) +
    sum(plats.map((x) => x.tenants * x.p.pricePerTenantMonthly));

  const cashSchedule = new Array(N).fill(0);
  const serviceCashByLine = new Map(inputs.services.map((s) => [`service:${s.id}`, new Array(N).fill(0)]));
  const sortedHires = Object.entries(inputs.capacity.hiresByMonth || {}).sort(([a], [b]) => (a < b ? -1 : 1));

  const monthly: MotionMonth[] = [];

  for (let m = 0; m < N; m++) {
    const label = labels[m];
    const lines: Record<string, LineMonth> = {};
    let newMRR = 0, expansionMRR = 0, churnMRR = 0;
    const newUnits = new Map<string, number>(); // source units for cross-sell
    const survival = new Map<string, number>(); // this month's account survival per line
    let acctBefore = 0, acctAfter = 0;

    const mkLine = (ref: string, revenue: number, cash: number, channel: ChannelSplit, units: number, extra: Partial<LineMonth> = {}): LineMonth => {
      const direct = revenue * channel.directShare;
      const partner = revenue - direct;
      return { ref, kind: kindOf(ref), recurring: isRecurringRef(ref), revenue, cash, direct, partner, partnerFees: partner * (channel.partnerFeePct || 0) / 100, units, ...extra };
    };

    // ── retainers ──
    let retainerHours = 0;
    for (const x of ret) {
      const { r } = x;
      const before = sum(x.cohorts.map((c) => c.count));
      let cash = 0;
      for (const c of x.cohorts) {
        const age = m - c.start;
        if (age > 0 && age % r.termMonths === 0) {
          const lost = c.count * (1 - r.renewalRate);
          churnMRR += lost * r.annualPrice / 12;
          c.count -= lost;
          if (r.billing === 'upfront') cash += c.count * r.annualPrice * r.termMonths / 12;
        }
      }
      const after = sum(x.cohorts.map((c) => c.count));
      acctBefore += before; acctAfter += after;
      survival.set(x.ref, before > 0 ? after / before : 1);
      const arr = arrivals.get(x.ref)![m];
      const added = at(r.newClientsPerMonth, m) + arr.total;
      if (added > 0) {
        x.cohorts.push({ start: m, count: added });
        if (r.billing === 'upfront') cash += added * r.annualPrice * r.termMonths / 12;
      }
      expansionMRR += arr.fromRecurring * r.annualPrice / 12;
      newMRR += (added - arr.fromRecurring) * r.annualPrice / 12;
      newUnits.set(x.ref, added);
      const active = after + added;
      const revenue = active * r.annualPrice / 12;
      if (r.billing === 'monthly') cash = revenue;
      retainerHours += active * r.includedHoursPerYear / 12 * r.hoursUtilisation;
      lines[x.ref] = mkLine(x.ref, revenue, cash, r.channel, active);
    }

    // ── subscriptions ──
    for (const x of subs) {
      const { s } = x;
      const spa = x.accounts > 0 ? x.seats / x.accounts : s.seatsPerAccount;
      const lostAcc = x.accounts * s.monthlyChurn;
      const lostSeats = lostAcc * spa;
      churnMRR += lostSeats * s.pricePerSeatMonthly;
      if (s.kind === 'enterprise') { acctBefore += x.accounts; acctAfter += x.accounts - lostAcc; }
      survival.set(x.ref, 1 - s.monthlyChurn);
      x.accounts -= lostAcc;
      x.seats -= lostSeats;
      const grow = x.seats * s.monthlySeatExpansion;
      x.seats += grow;
      expansionMRR += grow * s.pricePerSeatMonthly;
      const arr = arrivals.get(x.ref)![m];
      const added = at(s.newAccountsPerMonth, m) + arr.total;
      x.accounts += added;
      x.seats += added * s.seatsPerAccount;
      expansionMRR += arr.fromRecurring * s.seatsPerAccount * s.pricePerSeatMonthly;
      newMRR += (added - arr.fromRecurring) * s.seatsPerAccount * s.pricePerSeatMonthly;
      newUnits.set(x.ref, added);
      const revenue = x.seats * s.pricePerSeatMonthly;
      lines[x.ref] = mkLine(x.ref, revenue, revenue, s.channel, x.accounts, { subUnits: x.seats });
    }

    // ── platform (per tenant) ──
    let platformAccounts = 0, platformTenants = 0;
    for (const x of plats) {
      const { p } = x;
      const tpa = x.accounts > 0 ? x.tenants / x.accounts : p.tenantsPerNewAccount;
      const lostAcc = x.accounts * p.monthlyChurn;
      const lostTenants = lostAcc * tpa;
      churnMRR += lostTenants * p.pricePerTenantMonthly;
      acctBefore += x.accounts; acctAfter += x.accounts - lostAcc;
      survival.set(x.ref, 1 - p.monthlyChurn);
      x.accounts -= lostAcc;
      x.tenants -= lostTenants;
      const grow = x.tenants * p.monthlyTenantGrowth;
      x.tenants += grow;
      expansionMRR += grow * p.pricePerTenantMonthly;
      const arr = arrivals.get(x.ref)![m];
      const added = at(p.newAccountsPerMonth, m) + arr.total;
      x.accounts += added;
      x.tenants += added * p.tenantsPerNewAccount;
      expansionMRR += arr.fromRecurring * p.tenantsPerNewAccount * p.pricePerTenantMonthly;
      newMRR += (added - arr.fromRecurring) * p.tenantsPerNewAccount * p.pricePerTenantMonthly;
      newUnits.set(x.ref, added);
      platformAccounts += x.accounts;
      platformTenants += x.tenants;
      const revenue = x.tenants * p.pricePerTenantMonthly;
      lines[x.ref] = mkLine(x.ref, revenue, revenue, p.channel, x.accounts, { subUnits: x.tenants });
    }

    // ── services, capped by billable capacity ──
    let people = inputs.capacity.billablePeople;
    for (const [k, v] of sortedHires) if (k <= label) people += v;
    people = Math.max(0, people);
    const allHours = people * inputs.capacity.hoursPerPersonMonthly;
    const available = allHours * inputs.capacity.targetUtilisation;
    const retainerServed = Math.min(retainerHours, available);
    let remaining = available - retainerServed;
    let serviceDemand = 0, serviceServed = 0;
    for (const s of inputs.services) {
      const ref = `service:${s.id}`;
      const arr = arrivals.get(ref)![m];
      const demandEng = at(s.engagementsPerMonth, m) + arr.total;
      const demandHours = demandEng * s.hoursPerEngagement;
      const served = Math.min(demandHours, remaining);
      remaining -= served;
      serviceDemand += demandHours;
      serviceServed += served;
      const servedEng = served / s.hoursPerEngagement;
      newUnits.set(ref, servedEng);
      const revenue = served * s.ratePerHour;
      const lag = s.paymentLagMonths || 0;
      if (m + lag < N) {
        cashSchedule[m + lag] += revenue;
        serviceCashByLine.get(ref)![m + lag] += revenue;
      }
      lines[ref] = mkLine(ref, revenue, 0, s.channel, servedEng, { demandHours, servedHours: served });
    }
    for (const s of inputs.services) {
      const ref = `service:${s.id}`;
      lines[ref].cash = serviceCashByLine.get(ref)![m];
    }

    // ── cross-sell: schedule arrivals (lag >= 1, so never this month) ──
    for (const x of inputs.crossSell) {
      const units = (newUnits.get(x.from) || 0) * x.rate;
      const t = m + x.lagMonths;
      if (units <= 0 || t >= N) continue;
      const a = arrivals.get(x.to)![t];
      a.total += units;
      if (isRecurringRef(x.from)) a.fromRecurring += units;
    }

    // ── multi-line accounts ──
    // Pools decay with the survival of the account line they sit in. Accounts that
    // only sit in a service line (a recurring client buying a service) and the
    // starting pool follow aggregate account survival.
    const aggSurvival = acctBefore > 0 ? acctAfter / acctBefore : 1;
    startingPool *= aggSurvival;
    for (const [ref, v] of pools) pools.set(ref, v * (ref === AGG ? aggSurvival : survival.get(ref) ?? 1));
    for (const [ref, v] of dupPools) dupPools.set(ref, v * (survival.get(ref) ?? 1));
    for (const ref of lineRefs(inputs)) {
      const arr = arrivals.get(ref)![m];
      if (arr.total <= 0) continue;
      if (isAccountRef(ref)) {
        // Converted into an account line: the client now holds two or more lines.
        // From a recurring source, the same client is also in the source line's count.
        pools.set(ref, (pools.get(ref) || 0) + arr.total);
        dupPools.set(ref, (dupPools.get(ref) || 0) + arr.fromRecurring);
      } else if (arr.fromRecurring > 0) {
        // A recurring client bought a service: multi-line, not a new account.
        pools.set(AGG, (pools.get(AGG) || 0) + arr.fromRecurring);
      }
      // Service → service conversions involve no recurring account and are not counted.
    }

    const retainerClients = sum(ret.map((x) => lines[x.ref].units));
    const enterpriseAccounts = sum(subs.filter((x) => x.s.kind === 'enterprise').map((x) => x.accounts));
    const grossAccounts = retainerClients + enterpriseAccounts + platformAccounts;
    const dup = sum([...dupPools.values()]);
    const distinctAccounts = Math.max(0, grossAccounts - dup);
    const multiLineAccounts = Math.min(distinctAccounts, startingPool + sum([...pools.values()]));

    // ── totals ──
    const L = Object.values(lines);
    const recurringRevenue = sum(L.filter((l) => l.recurring).map((l) => l.revenue));
    const nonRecurringRevenue = sum(L.filter((l) => !l.recurring).map((l) => l.revenue));
    const recurringCash = sum(L.filter((l) => l.recurring).map((l) => l.cash));
    const mrr = recurringRevenue;
    const deliveryCost = people * (inputs.capacity.loadedCostPerPersonMonthly || 0);

    const row: MotionMonth = {
      index: m, month: label, lines,
      recurringRevenue, nonRecurringRevenue, revenue: recurringRevenue + nonRecurringRevenue,
      cash: recurringCash + cashSchedule[m],
      mrr, arr: mrr * 12, newMRR, expansionMRR, churnMRR,
      direct: sum(L.map((l) => l.direct)), partner: sum(L.map((l) => l.partner)), partnerFees: sum(L.map((l) => l.partnerFees)),
      billablePeople: people, availableHours: available, retainerHours, retainerHoursShortfall: retainerHours - retainerServed,
      serviceDemandHours: serviceDemand, servedHours: retainerServed + serviceServed, unservedHours: serviceDemand - serviceServed,
      utilisation: allHours > 0 ? (retainerServed + serviceServed) / allHours : 0,
      deliveryCost,
      retainerClients, enterpriseAccounts, platformAccounts, platformTenants,
      multiLineAccounts, multiLineShare: distinctAccounts > 0 ? multiLineAccounts / distinctAccounts : 0,
      ttmMonths: 0, revenueTTM: 0, recurringRevenueTTM: 0, nonRecurringRevenueTTM: 0, cashTTM: 0, recurringShareTTM: 0, partnerShareTTM: 0,
      grr: null, nrr: null, arrGrowth: null,
    };

    // ── trailing twelve months ──
    const win = [...monthly.slice(Math.max(0, m - 11)), row];
    row.ttmMonths = win.length;
    row.revenueTTM = sum(win.map((w) => w.revenue));
    row.recurringRevenueTTM = sum(win.map((w) => w.recurringRevenue));
    row.nonRecurringRevenueTTM = sum(win.map((w) => w.nonRecurringRevenue));
    row.cashTTM = sum(win.map((w) => w.cash));
    row.recurringShareTTM = row.revenueTTM > 0 ? row.recurringRevenueTTM / row.revenueTTM : 0;
    row.partnerShareTTM = row.revenueTTM > 0 ? sum(win.map((w) => w.partner)) / row.revenueTTM : 0;
    if (m >= 11) {
      // Flow-based retention: churn and expansion over the window against MRR at the window start.
      // Approximation: churn of accounts won inside the window also counts, so GRR reads slightly low.
      const baseMRR = m === 11 ? openingMRR : monthly[m - 12].mrr;
      if (baseMRR > 0) {
        const churn = sum(win.map((w) => w.churnMRR));
        const exp = sum(win.map((w) => w.expansionMRR));
        row.grr = (baseMRR - churn) / baseMRR;
        row.nrr = (baseMRR - churn + exp) / baseMRR;
        row.arrGrowth = row.arr / (baseMRR * 12) - 1;
      }
    }
    monthly.push(row);
  }

  // ── years ──
  const years: MotionYear[] = [];
  for (const row of monthly) {
    const y = Number(row.month.slice(0, 4));
    let yr = years.find((x) => x.year === y);
    if (!yr) { yr = { year: y, months: 0, recurringRevenue: 0, nonRecurringRevenue: 0, revenue: 0, cash: 0, exitARR: 0, partnerFees: 0, deliveryCost: 0, byLine: {} }; years.push(yr); }
    yr.months += 1;
    yr.recurringRevenue += row.recurringRevenue;
    yr.nonRecurringRevenue += row.nonRecurringRevenue;
    yr.revenue += row.revenue;
    yr.cash += row.cash;
    yr.exitARR = row.arr;
    yr.partnerFees += row.partnerFees;
    yr.deliveryCost += row.deliveryCost;
    for (const [ref, l] of Object.entries(row.lines)) yr.byLine[ref] = (yr.byLine[ref] || 0) + l.revenue;
  }

  // ── exit view ──
  const last = monthly[N - 1];
  const exit = exitView(inputs, last, monthly);

  return {
    currency: inputs.currency,
    label: inputs.label,
    monthly,
    years,
    exit,
    gates: checkGates({ monthly }, inputs.gates, actuals, asOfMonth),
    opening: { mrr: openingMRR, arr: openingMRR * 12 },
  };
}

function exitView(inputs: MotionInputs, last: MotionMonth, monthly: MotionMonth[]): ExitView {
  let topClientShare = 0, top5Share = 0;
  let source: ExitView['concentrationSource'] = 'model-estimate';
  let note = 'Estimated from average account size per line (retainer tier price, enterprise seats, platform tenants, served engagements over the trailing window). Real accounts vary in size, so this understates concentration. Pass knownTopAccountsAnnual to use actual figures.';
  const ttm = last.revenueTTM;
  // Annualise the trailing window when the plan is shorter than 12 months.
  const annualRevenue = last.ttmMonths > 0 ? ttm * 12 / last.ttmMonths : 0;

  if (inputs.knownTopAccountsAnnual && inputs.knownTopAccountsAnnual.length) {
    const k = [...inputs.knownTopAccountsAnnual].sort((a, b) => b - a);
    topClientShare = annualRevenue > 0 ? k[0] / annualRevenue : 0;
    top5Share = annualRevenue > 0 ? sum(k.slice(0, 5)) / annualRevenue : 0;
    source = 'known';
    note = 'From knownTopAccountsAnnual against annualised trailing revenue.';
  } else if (annualRevenue > 0) {
    // Buckets of (annual value per account, number of accounts).
    const buckets: Array<[number, number]> = [];
    for (const l of Object.values(last.lines)) {
      if (l.kind === 'retainer' && l.units > 0) buckets.push([l.revenue * 12 / l.units, Math.floor(l.units)]);
      if (l.kind === 'platform' && l.units > 0) buckets.push([l.revenue * 12 / l.units, Math.floor(l.units)]);
      if (l.kind === 'subscription' && l.units > 0) {
        const seg = inputs.subscriptions.find((s) => `subscription:${s.id}` === l.ref)!;
        if (seg.kind === 'enterprise') buckets.push([l.revenue * 12 / l.units, Math.floor(l.units)]);
      }
    }
    const win = monthly.slice(Math.max(0, monthly.length - 12));
    for (const s of inputs.services) {
      const ref = `service:${s.id}`;
      const eng = sum(win.map((w) => w.lines[ref].units));
      if (eng > 0) buckets.push([s.hoursPerEngagement * s.ratePerHour, Math.floor(eng)]);
    }
    buckets.sort((a, b) => b[0] - a[0]);
    let taken = 0, top5 = 0;
    for (const [v, n] of buckets) {
      const take = Math.min(n, 5 - taken);
      top5 += take * v; taken += take;
      if (taken >= 5) break;
    }
    topClientShare = buckets.length ? Math.min(1, buckets[0][0] / annualRevenue) : 0;
    top5Share = Math.min(1, top5 / annualRevenue);
  }

  return {
    month: last.month,
    arr: last.arr,
    revenueTTM: ttm,
    cashTTM: last.cashTTM,
    recurringShareTTM: last.recurringShareTTM,
    grr: last.grr,
    nrr: last.nrr,
    arrGrowth: last.arrGrowth,
    topClientShare,
    top5Share,
    concentrationSource: source,
    concentrationNote: note,
    multiLineShare: last.multiLineShare,
  };
}

/**
 * Check dated gates against the plan and, where given, against actuals.
 * Can be called on its own later with fresh actuals, without re-running the model.
 * `asOfMonth` ('YYYY-MM'): gates on or before it with no actual are 'awaiting'; later ones are 'future'.
 */
export function checkGates(result: Pick<MotionResult, 'monthly'>, gates: Gate[], actuals: MotionActuals = {}, asOfMonth?: string): GateResult[] {
  const ok = (v: number, g: Gate) => (g.op === '>=' ? v >= g.target : v <= g.target);
  return gates.map((g) => {
    const row = result.monthly.find((r) => r.month === g.month);
    const raw = row ? (row as unknown as Record<string, unknown>)[g.metric] : undefined;
    const planValue = typeof raw === 'number' ? raw : null;
    const planStatus: GateResult['planStatus'] = !row ? 'out-of-horizon' : planValue !== null && ok(planValue, g) ? 'meets' : 'misses';
    const a = actuals[g.month]?.[g.metric];
    const actualValue = typeof a === 'number' ? a : null;
    let actualStatus: GateResult['actualStatus'];
    if (actualValue !== null) actualStatus = ok(actualValue, g) ? 'pass' : 'miss';
    else actualStatus = asOfMonth && g.month <= asOfMonth ? 'awaiting' : 'future';
    return { ...g, planValue, planStatus, actualValue, actualStatus, triggered: actualStatus === 'miss' };
  });
}
