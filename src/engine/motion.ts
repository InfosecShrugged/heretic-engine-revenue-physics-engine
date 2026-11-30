// ─────────────────────────────────────────────────────────────────────────────
// OpptyCon engine — REVENUE MOTION model (services + recurring)
//
// `computeModel` (core.ts) models ONE SaaS ARR line. This module models a firm
// that sells several lines at once: retainers by tier, individual and enterprise
// subscriptions, a platform priced per tenant, a partner program, and billable
// services, through direct and partner channels, with clients moving between
// lines.
//
// It is deliberately SEPARATE from computeModel: the golden tests pin core.ts
// byte-for-byte and nothing here touches it.
//
// Pure + deterministic: no I/O, no clock. The headless runner
// (scripts/run-model.mjs) and the tests call the same `computeRevenueMotion`.
// The inputs format is also published as JSON Schema: schema/model-inputs.schema.json.
//
// Core rules
//   • Every line is RECURRING or NON-RECURRING. Non-recurring revenue counts as
//     revenue and cash, NEVER as MRR/ARR. ARR and cash are reported separately.
//   • Any price may be a single figure or a range {low, high}; the model uses the
//     midpoint. Prices are converted to the reporting currency at a set rate.
//   • Billable capacity caps services revenue. Retainer hours used are served
//     first; service lines are then served in the order listed. Unserved demand
//     is reported and earns nothing.
//   • Counts are expected values and stay fractional.
//
// Recurring lines run on one cohort engine: each month's new clients/accounts
// form a cohort with its own price path (first-year price, seat or tenant growth)
// and its own churn (renewal at term end, or monthly churn).
// ─────────────────────────────────────────────────────────────────────────────

export type Currency = 'USD' | 'EUR';
/** A single figure, or a range whose midpoint is used. */
export type Price = number | { low: number; high: number };
/** A number for every month, or one value per month (a short array repeats its last value). */
export type Series = number | number[];
export type Billing = 'upfront' | 'monthly';

/** Direct vs partner split for one line. `partnerFeePct` is the share of partner-sourced revenue paid to the partner. */
export interface ChannelSplit {
  directShare: number; // 0–1
  partnerFeePct?: number; // 0–100
}

export interface RetainerTier {
  id: string;
  currency?: Currency;
  annualPrice: Price;
  /** Contract term in years (e.g. 1, 2, 0.5). Must come to a whole number of months. */
  termYears: number;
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

export interface IndividualPlan {
  id: string;
  currency?: Currency;
  /** monthly: `price` is per month, churn is `monthlyChurn`. yearly: `price` is per year, paid upfront, churn is `renewalRate` at each anniversary. */
  billing: 'monthly' | 'yearly';
  price: Price;
  /** Optional price for a subscriber's first year, in the same unit as `price`. */
  firstYearPrice?: Price;
  startingSubscribers: number;
  newSubscribersPerMonth: Series;
  monthlyChurn?: number; // monthly plans (0–1)
  renewalRate?: number; // yearly plans (0–1)
  channel: ChannelSplit;
}

/** Whole-account volume discount: an account with at least `minSeats` seats gets `discountPct` off every seat. */
export interface VolumeDiscount {
  minSeats: number;
  discountPct: number; // 0–100
}

export interface EnterprisePlan {
  id: string;
  currency?: Currency;
  pricePerSeatMonthly: Price;
  volumeDiscounts?: VolumeDiscount[];
  startingAccounts: number;
  startingSeatsPerAccount: number;
  seatsPerNewAccount: number;
  newAccountsPerMonth: Series;
  monthlyChurn: number; // share of accounts lost per month (0–1)
  monthlySeatExpansion: number; // seat growth inside surviving accounts per month (>= 0)
  channel: ChannelSplit;
}

export interface PlatformLine {
  id: string;
  currency?: Currency;
  pricePerTenantMonthly: Price;
  startingAccounts: number;
  startingTenantsPerAccount: number;
  tenantsPerNewAccount: number;
  newAccountsPerMonth: Series;
  /** Tenant growth inside surviving accounts per month (>= 0). */
  monthlyTenantGrowth: number;
  monthlyChurn: number; // share of accounts lost per month (0–1)
  channel: ChannelSplit;
}

export interface PartnerProgram {
  id: string;
  currency?: Currency;
  annualProgramFee: Price;
  annualFeePerNamedClient: Price;
  namedClientsPerPartner: number;
  startingPartners: number;
  newPartnersPerMonth: Series;
  /** Share of partners renewing each year (0–1). */
  renewalRate: number;
  billing: Billing;
  /** Whether program fees count as recurring (ARR). If false they count as cash only. */
  recurring: boolean;
}

export interface ServiceRates {
  currency?: Currency;
  business: Price;
  afterHours: Price;
  advisory: Price;
}

/** Share of a line's hours billed at each rate. Must sum to 1. */
export interface HoursMix {
  business: number;
  afterHours: number;
  advisory: number;
}

export interface ServiceLine {
  id: string;
  engagementsPerMonth: Series;
  hoursPerEngagement: number;
  hoursMix: HoursMix;
  /**
   * Optional fixed price per engagement. When set, revenue = engagements served × this
   * price (the hourly rates are not used for this line); its hours still take up capacity.
   */
  pricePerEngagement?: Price;
  /** Currency of pricePerEngagement. Defaults to inputCurrency. */
  currency?: Currency;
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
  loadedCostPerPersonMonthly?: Price;
  currency?: Currency;
}

export interface Services {
  rates: ServiceRates;
  capacity: ServicesCapacity;
  lines: ServiceLine[];
}

/**
 * Conversion from one line to another. Line refs:
 * 'retainer:<id>' | 'individual:<id>' | 'enterprise:<id>' | 'platform:<id>' | 'partner:<id>' | 'service:<id>'.
 * Source units: new clients/subscribers/accounts/partners, or served engagements (service).
 * Converted units arrive in the target line `lagMonths` later (minimum 1) as new units there.
 */
export interface CrossSellRule {
  from: string;
  to: string;
  rate: number; // 0–1
  lagMonths: number;
}

export const GLOBAL_GATE_METRICS = [
  'mrr', 'arr', 'cash', 'cashTTM', 'revenueTTM', 'recurringRevenueTTM', 'nonRecurringRevenueTTM',
  'recurringShareTTM', 'grr', 'nrr', 'arrGrowth', 'retainerClients', 'individualSubscribers',
  'enterpriseAccounts', 'enterpriseSeats', 'platformAccounts', 'platformTenants', 'partners',
  'multiLineShare', 'largestClientShareOfARR', 'utilisation', 'unservedHours', 'partnerShareTTM',
] as const;
export const LINE_GATE_METRICS = ['revenue', 'mrr', 'arr', 'cash', 'units', 'subUnits', 'revenueTTM', 'cashTTM'] as const;
export type GlobalGateMetric = (typeof GLOBAL_GATE_METRICS)[number];
export type LineGateMetric = (typeof LINE_GATE_METRICS)[number];

/** A dated target. With `line`, the metric is read from that line (a LineGateMetric); without, from the whole business. */
export interface Gate {
  id: string;
  month: string; // 'YYYY-MM'
  line?: string;
  metric: GlobalGateMetric | LineGateMetric;
  op: '>=' | '<=';
  target: number;
  ifMissed: string;
}

export interface MotionInputs {
  label?: string;
  reportingCurrency: Currency;
  /** Currency of every price that does not name its own. */
  inputCurrency: Currency;
  exchangeRate: { usdPerEur: number };
  planStartMonth: string; // 'YYYY-MM'
  months: number;
  retainers: RetainerTier[];
  individualPlans: IndividualPlan[];
  enterprisePlans: EnterprisePlan[];
  platforms: PlatformLine[];
  partnerPrograms: PartnerProgram[];
  services: Services;
  crossSell: CrossSellRule[];
  /** Accounts already holding two or more lines at plan start. */
  startingMultiLineAccounts?: number;
  gates: Gate[];
  /** ARR of the largest known client accounts (in inputCurrency). When given, the exit view uses these instead of the model estimate. */
  knownLargestAccountsARR?: Price[];
}

/**
 * Actual values per month, keyed 'YYYY-MM'. Business-wide metrics by name; per-line
 * metrics as "<line ref>.<metric>", e.g. { "2028-06": { "arr": 1900000, "retainer:core.units": 14 } }.
 */
export type MotionActuals = Record<string, Record<string, number>>;

export type LineKind = 'retainer' | 'individual' | 'enterprise' | 'platform' | 'partner' | 'service';

export interface LineMonth {
  ref: string;
  kind: LineKind;
  recurring: boolean;
  revenue: number;
  /** Recurring lines: monthly recurring revenue. Non-recurring lines: 0. */
  mrr: number;
  cash: number;
  direct: number;
  partner: number;
  partnerFees: number;
  /** Clients, subscribers, accounts or partners; served engagements for services. */
  units: number;
  /** Seats (enterprise), tenants (platform), named clients (partner). */
  subUnits?: number;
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
  contractionMRR: number;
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
  individualSubscribers: number;
  enterpriseAccounts: number;
  enterpriseSeats: number;
  platformAccounts: number;
  platformTenants: number;
  partners: number;
  multiLineAccounts: number;
  multiLineShare: number;
  /** Largest single client account's ARR over total ARR (model estimate; see exit view). */
  largestClientShareOfARR: number;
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
  largestClientShareOfARR: number;
  top5ShareOfARR: number;
  concentrationSource: 'known' | 'model-estimate';
  concentrationNote: string;
  multiLineShare: number;
}

export interface GateResult {
  id: string;
  month: string;
  line?: string;
  metric: string;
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
  reportingCurrency: Currency;
  label?: string;
  monthly: MotionMonth[];
  years: MotionYear[];
  exit: ExitView;
  gates: GateResult[];
  opening: { mrr: number; arr: number };
}

// ── helpers ──────────────────────────────────────────────────────────────────

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const EPS = 1e-9;

export function monthLabel(start: string, offset: number): string {
  const [y, m] = start.split('-').map(Number);
  const t = y * 12 + (m - 1) + offset;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}

/** Midpoint of a price range, or the figure itself. */
export function midpoint(p: Price): number {
  return typeof p === 'number' ? p : (p.low + p.high) / 2;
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
    ...inputs.individualPlans.map((p) => `individual:${p.id}`),
    ...inputs.enterprisePlans.map((p) => `enterprise:${p.id}`),
    ...inputs.platforms.map((p) => `platform:${p.id}`),
    ...inputs.partnerPrograms.map((p) => `partner:${p.id}`),
    ...inputs.services.lines.map((s) => `service:${s.id}`),
  ];
}

/** Returns a list of problems; empty means the inputs are usable. Structural checks also live in the JSON Schema. */
export function validateMotionInputs(inputs: MotionInputs): string[] {
  const errs: string[] = [];
  const share = (v: unknown, where: string) => {
    if (typeof v !== 'number' || !(v >= 0 && v <= 1)) errs.push(`${where} must be between 0 and 1 (got ${v})`);
  };
  const nonNeg = (v: unknown, where: string) => {
    if (typeof v !== 'number' || !(v >= 0)) errs.push(`${where} must be a number >= 0 (got ${v})`);
  };
  const price = (p: unknown, where: string) => {
    if (typeof p === 'number') { nonNeg(p, where); return; }
    const r = p as { low?: unknown; high?: unknown } | null;
    if (!r || typeof r.low !== 'number' || typeof r.high !== 'number' || !(r.low >= 0) || !(r.high >= r.low)) {
      errs.push(`${where} must be a number >= 0 or a range {low, high} with 0 <= low <= high`);
    }
  };
  const cur = (c: unknown, where: string) => {
    if (c !== undefined && c !== 'USD' && c !== 'EUR') errs.push(`${where} must be 'USD' or 'EUR'`);
  };
  const ch = (c: ChannelSplit | undefined, where: string) => {
    if (!c) { errs.push(`${where}.channel is required`); return; }
    share(c.directShare, `${where}.channel.directShare`);
    if (c.partnerFeePct !== undefined && !(c.partnerFeePct >= 0 && c.partnerFeePct <= 100)) errs.push(`${where}.channel.partnerFeePct must be 0–100`);
  };

  if (!MONTH_RE.test(String(inputs.planStartMonth))) errs.push(`planStartMonth must be 'YYYY-MM' (got ${inputs.planStartMonth})`);
  if (!Number.isInteger(inputs.months) || inputs.months < 1) errs.push(`months must be a whole number >= 1 (got ${inputs.months})`);
  cur(inputs.reportingCurrency ?? 'x', 'reportingCurrency');
  cur(inputs.inputCurrency ?? 'x', 'inputCurrency');
  if (!inputs.exchangeRate || !(inputs.exchangeRate.usdPerEur > 0)) errs.push('exchangeRate.usdPerEur must be > 0');
  for (const k of ['retainers', 'individualPlans', 'enterprisePlans', 'platforms', 'partnerPrograms', 'crossSell', 'gates'] as const) {
    if (!Array.isArray(inputs[k])) errs.push(`${k} must be an array`);
  }
  if (!inputs.services || !Array.isArray(inputs.services.lines)) errs.push('services.lines must be an array');
  if (errs.length) return errs;

  const seen = new Set<string>();
  for (const ref of lineRefs(inputs)) {
    if (seen.has(ref)) errs.push(`duplicate line id: ${ref}`);
    seen.add(ref);
  }
  for (const r of inputs.retainers) {
    const w = `retainer:${r.id}`;
    cur(r.currency, `${w}.currency`);
    price(r.annualPrice, `${w}.annualPrice`);
    const tm = r.termYears * 12;
    if (!(r.termYears > 0) || Math.abs(tm - Math.round(tm)) > 1e-9) errs.push(`${w}.termYears must be > 0 and come to whole months (got ${r.termYears})`);
    if (r.billing !== 'upfront' && r.billing !== 'monthly') errs.push(`${w}.billing must be 'upfront' or 'monthly'`);
    nonNeg(r.startingClients, `${w}.startingClients`);
    share(r.renewalRate, `${w}.renewalRate`);
    nonNeg(r.includedHoursPerYear, `${w}.includedHoursPerYear`);
    share(r.hoursUtilisation, `${w}.hoursUtilisation`);
    ch(r.channel, w);
  }
  for (const p of inputs.individualPlans) {
    const w = `individual:${p.id}`;
    cur(p.currency, `${w}.currency`);
    price(p.price, `${w}.price`);
    if (p.firstYearPrice !== undefined) price(p.firstYearPrice, `${w}.firstYearPrice`);
    nonNeg(p.startingSubscribers, `${w}.startingSubscribers`);
    if (p.billing === 'monthly') share(p.monthlyChurn, `${w}.monthlyChurn`);
    else if (p.billing === 'yearly') share(p.renewalRate, `${w}.renewalRate`);
    else errs.push(`${w}.billing must be 'monthly' or 'yearly'`);
    ch(p.channel, w);
  }
  for (const p of inputs.enterprisePlans) {
    const w = `enterprise:${p.id}`;
    cur(p.currency, `${w}.currency`);
    price(p.pricePerSeatMonthly, `${w}.pricePerSeatMonthly`);
    for (const [i, d] of (p.volumeDiscounts || []).entries()) {
      nonNeg(d.minSeats, `${w}.volumeDiscounts[${i}].minSeats`);
      if (!(d.discountPct >= 0 && d.discountPct <= 100)) errs.push(`${w}.volumeDiscounts[${i}].discountPct must be 0–100`);
    }
    nonNeg(p.startingAccounts, `${w}.startingAccounts`);
    nonNeg(p.startingSeatsPerAccount, `${w}.startingSeatsPerAccount`);
    nonNeg(p.seatsPerNewAccount, `${w}.seatsPerNewAccount`);
    share(p.monthlyChurn, `${w}.monthlyChurn`);
    nonNeg(p.monthlySeatExpansion, `${w}.monthlySeatExpansion`);
    ch(p.channel, w);
  }
  for (const p of inputs.platforms) {
    const w = `platform:${p.id}`;
    cur(p.currency, `${w}.currency`);
    price(p.pricePerTenantMonthly, `${w}.pricePerTenantMonthly`);
    nonNeg(p.startingAccounts, `${w}.startingAccounts`);
    nonNeg(p.startingTenantsPerAccount, `${w}.startingTenantsPerAccount`);
    nonNeg(p.tenantsPerNewAccount, `${w}.tenantsPerNewAccount`);
    nonNeg(p.monthlyTenantGrowth, `${w}.monthlyTenantGrowth`);
    share(p.monthlyChurn, `${w}.monthlyChurn`);
    ch(p.channel, w);
  }
  for (const p of inputs.partnerPrograms) {
    const w = `partner:${p.id}`;
    cur(p.currency, `${w}.currency`);
    price(p.annualProgramFee, `${w}.annualProgramFee`);
    price(p.annualFeePerNamedClient, `${w}.annualFeePerNamedClient`);
    nonNeg(p.namedClientsPerPartner, `${w}.namedClientsPerPartner`);
    nonNeg(p.startingPartners, `${w}.startingPartners`);
    share(p.renewalRate, `${w}.renewalRate`);
    if (p.billing !== 'upfront' && p.billing !== 'monthly') errs.push(`${w}.billing must be 'upfront' or 'monthly'`);
    if (typeof p.recurring !== 'boolean') errs.push(`${w}.recurring must be true or false`);
  }
  const sv = inputs.services;
  cur(sv.rates?.currency, 'services.rates.currency');
  for (const k of ['business', 'afterHours', 'advisory'] as const) price(sv.rates?.[k], `services.rates.${k}`);
  const c = sv.capacity;
  if (!c) errs.push('services.capacity is required');
  else {
    cur(c.currency, 'services.capacity.currency');
    nonNeg(c.billablePeople, 'services.capacity.billablePeople');
    nonNeg(c.hoursPerPersonMonthly, 'services.capacity.hoursPerPersonMonthly');
    share(c.targetUtilisation, 'services.capacity.targetUtilisation');
    if (c.loadedCostPerPersonMonthly !== undefined) price(c.loadedCostPerPersonMonthly, 'services.capacity.loadedCostPerPersonMonthly');
    for (const k of Object.keys(c.hiresByMonth || {})) if (!MONTH_RE.test(k)) errs.push(`services.capacity.hiresByMonth key must be 'YYYY-MM' (got ${k})`);
  }
  for (const s of sv.lines) {
    const w = `service:${s.id}`;
    if (!(s.hoursPerEngagement > 0)) errs.push(`${w}.hoursPerEngagement must be > 0`);
    const mx = s.hoursMix;
    if (!mx) errs.push(`${w}.hoursMix is required`);
    else {
      for (const k of ['business', 'afterHours', 'advisory'] as const) share(mx[k], `${w}.hoursMix.${k}`);
      if (Math.abs(mx.business + mx.afterHours + mx.advisory - 1) > 1e-6) errs.push(`${w}.hoursMix must sum to 1`);
    }
    if (s.pricePerEngagement !== undefined) price(s.pricePerEngagement, `${w}.pricePerEngagement`);
    cur(s.currency, `${w}.currency`);
    if (s.paymentLagMonths !== undefined && !(Number.isInteger(s.paymentLagMonths) && s.paymentLagMonths >= 0)) errs.push(`${w}.paymentLagMonths must be a whole number >= 0`);
    ch(s.channel, w);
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
    if (g.line !== undefined) {
      if (!seen.has(g.line)) errs.push(`gate ${g.id}: unknown line ${g.line}`);
      if (!(LINE_GATE_METRICS as readonly string[]).includes(g.metric)) errs.push(`gate ${g.id}: line metric must be one of ${LINE_GATE_METRICS.join(', ')}`);
    } else if (!(GLOBAL_GATE_METRICS as readonly string[]).includes(g.metric)) {
      errs.push(`gate ${g.id}: metric must be one of ${GLOBAL_GATE_METRICS.join(', ')} (or set line)`);
    }
  }
  for (const [i, p] of (inputs.knownLargestAccountsARR || []).entries()) price(p, `knownLargestAccountsARR[${i}]`);
  return errs;
}

// ── cohort engine for recurring lines ────────────────────────────────────────

interface Cohort {
  start: number;
  count: number;
  /** Monthly price per unit at month m (reporting currency). */
  price: (m: number) => number;
  /** Seats / tenants / named clients per unit at month m. */
  sub?: (m: number) => number;
}

interface CohortLine {
  ref: string;
  kind: LineKind;
  recurring: boolean;
  isAccount: boolean;
  channel: ChannelSplit;
  /** Term in months with renewal at each term end; null means monthly churn. */
  term: number | null;
  renewalRate: number;
  monthlyChurn: number;
  billing: Billing;
  newUnits: Series;
  newCohort: (m0: number) => Omit<Cohort, 'start' | 'count'>;
  hoursPerUnitMonthly: number;
  cohorts: Cohort[];
}

interface Arrival { total: number; fromRecurring: number }
const AGG = '__aggregate__';

export function computeRevenueMotion(inputs: MotionInputs, actuals: MotionActuals = {}, asOfMonth?: string): MotionResult {
  const errs = validateMotionInputs(inputs);
  if (errs.length) throw new Error(`Invalid model inputs:\n- ${errs.join('\n- ')}`);

  const N = inputs.months;
  const rep = inputs.reportingCurrency;
  const usdPerEur = inputs.exchangeRate.usdPerEur;
  const fx = (amount: number, from: Currency | undefined) => {
    const f = from ?? inputs.inputCurrency;
    if (f === rep) return amount;
    return f === 'EUR' ? amount * usdPerEur : amount / usdPerEur;
  };
  const P = (p: Price, c: Currency | undefined) => fx(midpoint(p), c);
  const labels = Array.from({ length: N }, (_, m) => monthLabel(inputs.planStartMonth, m));
  const kindOf = (ref: string) => ref.split(':')[0] as LineKind;

  // ── build recurring lines ──
  const lines: CohortLine[] = [];
  const spreadTerm = (units: number, term: number, mk: (start: number) => Omit<Cohort, 'start' | 'count'>): Cohort[] =>
    // Start dates two terms back keep every opening client past any first-year price, with renewals spread evenly.
    Array.from({ length: term }, (_, k) => ({ start: -(k + 2 * term), count: units / term, ...mk(-(k + 2 * term)) }));

  for (const r of inputs.retainers) {
    const term = Math.round(r.termYears * 12);
    const monthly = P(r.annualPrice, r.currency) / 12;
    const mk = () => ({ price: () => monthly });
    lines.push({
      ref: `retainer:${r.id}`, kind: 'retainer', recurring: true, isAccount: true, channel: r.channel,
      term, renewalRate: r.renewalRate, monthlyChurn: 0, billing: r.billing, newUnits: r.newClientsPerMonth,
      newCohort: mk, hoursPerUnitMonthly: r.includedHoursPerYear / 12 * r.hoursUtilisation,
      cohorts: spreadTerm(r.startingClients, term, mk),
    });
  }
  for (const p of inputs.individualPlans) {
    const div = p.billing === 'yearly' ? 12 : 1;
    const regular = P(p.price, p.currency) / div;
    const first = p.firstYearPrice !== undefined ? P(p.firstYearPrice, p.currency) / div : regular;
    const mk = (start: number) => ({ price: (m: number) => (m - start < 12 ? first : regular) });
    const yearly = p.billing === 'yearly';
    lines.push({
      ref: `individual:${p.id}`, kind: 'individual', recurring: true, isAccount: false, channel: p.channel,
      term: yearly ? 12 : null, renewalRate: p.renewalRate ?? 1, monthlyChurn: p.monthlyChurn ?? 0,
      billing: yearly ? 'upfront' : 'monthly', newUnits: p.newSubscribersPerMonth, newCohort: mk, hoursPerUnitMonthly: 0,
      cohorts: yearly ? spreadTerm(p.startingSubscribers, 12, mk) : [{ start: -24, count: p.startingSubscribers, ...mk(-24) }],
    });
  }
  for (const p of inputs.enterprisePlans) {
    const list = P(p.pricePerSeatMonthly, p.currency);
    const tiers = [...(p.volumeDiscounts || [])].sort((a, b) => b.minSeats - a.minSeats);
    const perSeat = (seats: number) => list * (1 - (tiers.find((t) => seats >= t.minSeats)?.discountPct ?? 0) / 100);
    const mk = (seats0: number, from: number) => {
      const seats = (m: number) => seats0 * Math.pow(1 + p.monthlySeatExpansion, m - from);
      return { price: (m: number) => seats(m) * perSeat(seats(m)), sub: seats };
    };
    lines.push({
      ref: `enterprise:${p.id}`, kind: 'enterprise', recurring: true, isAccount: true, channel: p.channel,
      term: null, renewalRate: 1, monthlyChurn: p.monthlyChurn, billing: 'monthly', newUnits: p.newAccountsPerMonth,
      newCohort: (m0) => mk(p.seatsPerNewAccount, m0), hoursPerUnitMonthly: 0,
      cohorts: [{ start: -1, count: p.startingAccounts, ...mk(p.startingSeatsPerAccount, -1) }],
    });
  }
  for (const p of inputs.platforms) {
    const perTenant = P(p.pricePerTenantMonthly, p.currency);
    const mk = (t0: number, from: number) => {
      const tenants = (m: number) => t0 * Math.pow(1 + p.monthlyTenantGrowth, m - from);
      return { price: (m: number) => tenants(m) * perTenant, sub: tenants };
    };
    lines.push({
      ref: `platform:${p.id}`, kind: 'platform', recurring: true, isAccount: true, channel: p.channel,
      term: null, renewalRate: 1, monthlyChurn: p.monthlyChurn, billing: 'monthly', newUnits: p.newAccountsPerMonth,
      newCohort: (m0) => mk(p.tenantsPerNewAccount, m0), hoursPerUnitMonthly: 0,
      cohorts: [{ start: -1, count: p.startingAccounts, ...mk(p.startingTenantsPerAccount, -1) }],
    });
  }
  for (const p of inputs.partnerPrograms) {
    const monthly = (P(p.annualProgramFee, p.currency) + p.namedClientsPerPartner * P(p.annualFeePerNamedClient, p.currency)) / 12;
    const mk = () => ({ price: () => monthly, sub: () => p.namedClientsPerPartner });
    lines.push({
      ref: `partner:${p.id}`, kind: 'partner', recurring: p.recurring, isAccount: false,
      // Program fees are paid by partners: all partner channel, no partner fee.
      channel: { directShare: 0, partnerFeePct: 0 },
      term: 12, renewalRate: p.renewalRate, monthlyChurn: 0, billing: p.billing, newUnits: p.newPartnersPerMonth,
      newCohort: mk, hoursPerUnitMonthly: 0, cohorts: spreadTerm(p.startingPartners, 12, mk),
    });
  }
  const byRef = new Map(lines.map((l) => [l.ref, l]));
  const isRecurringRef = (ref: string) => (kindOf(ref) === 'service' ? false : byRef.get(ref)!.recurring);
  const isAccountRef = (ref: string) => byRef.get(ref)?.isAccount ?? false;

  const sv = inputs.services;
  const rate = {
    business: P(sv.rates.business, sv.rates.currency),
    afterHours: P(sv.rates.afterHours, sv.rates.currency),
    advisory: P(sv.rates.advisory, sv.rates.currency),
  };
  const blended = (mx: HoursMix) => mx.business * rate.business + mx.afterHours * rate.afterHours + mx.advisory * rate.advisory;
  const loadedCost = sv.capacity.loadedCostPerPersonMonthly !== undefined ? P(sv.capacity.loadedCostPerPersonMonthly, sv.capacity.currency) : 0;
  const sortedHires = Object.entries(sv.capacity.hiresByMonth || {}).sort(([a], [b]) => (a < b ? -1 : 1));

  const arrivals = new Map<string, Arrival[]>();
  for (const ref of lineRefs(inputs)) arrivals.set(ref, Array.from({ length: N }, () => ({ total: 0, fromRecurring: 0 })));
  const pools = new Map<string, number>();
  const dupPools = new Map<string, number>();
  let startingPool = inputs.startingMultiLineAccounts || 0;

  const openingMRR = sum(lines.filter((l) => l.recurring).map((l) => sum(l.cohorts.map((c) => c.count * c.price(-1)))));
  const cashSchedule = new Array(N).fill(0);
  const serviceCash = new Map(sv.lines.map((s) => [`service:${s.id}`, new Array(N).fill(0)]));
  const monthly: MotionMonth[] = [];

  for (let m = 0; m < N; m++) {
    const label = labels[m];
    const rows: Record<string, LineMonth> = {};
    let newMRR = 0, expansionMRR = 0, contractionMRR = 0, churnMRR = 0, retainerHours = 0;
    let acctBefore = 0, acctAfter = 0, largestUnitARR = 0;
    const newUnits = new Map<string, number>();
    const survival = new Map<string, number>();

    const mkRow = (ref: string, recurring: boolean, revenue: number, cash: number, channel: ChannelSplit, units: number, extra: Partial<LineMonth> = {}): LineMonth => {
      const direct = revenue * channel.directShare;
      const partner = revenue - direct;
      return { ref, kind: kindOf(ref), recurring, revenue, mrr: recurring ? revenue : 0, cash, direct, partner, partnerFees: partner * (channel.partnerFeePct || 0) / 100, units, ...extra };
    };

    // ── recurring lines ──
    for (const L of lines) {
      const before = sum(L.cohorts.map((c) => c.count));
      let cash = 0;
      const termCash = (c: Cohort, from: number) => {
        let s = 0;
        for (let j = from; j < from + L.term!; j++) s += c.price(j);
        return c.count * s;
      };
      for (const c of L.cohorts) {
        const age = m - c.start;
        const pPrev = c.price(m - 1);
        let lost = 0;
        const renewing = L.term !== null && age > 0 && age % L.term === 0;
        if (renewing) lost = c.count * (1 - L.renewalRate);
        else if (L.term === null && age > 0) lost = c.count * L.monthlyChurn;
        c.count -= lost;
        if (L.recurring) {
          churnMRR += lost * pPrev;
          const d = c.count * (c.price(m) - pPrev);
          if (d >= 0) expansionMRR += d; else contractionMRR -= d;
        }
        if (renewing && L.billing === 'upfront') cash += termCash(c, m);
      }
      const after = sum(L.cohorts.map((c) => c.count));
      if (L.isAccount) { acctBefore += before; acctAfter += after; }
      survival.set(L.ref, before > EPS ? after / before : 1);

      const arr = arrivals.get(L.ref)![m];
      const added = at(L.newUnits, m) + arr.total;
      if (added > 0) {
        const c: Cohort = { start: m, count: added, ...L.newCohort(m) };
        L.cohorts.push(c);
        const p0 = c.price(m);
        if (L.recurring) {
          expansionMRR += arr.fromRecurring * p0;
          newMRR += (added - arr.fromRecurring) * p0;
        }
        if (L.billing === 'upfront') cash += termCash(c, m);
      }
      newUnits.set(L.ref, added);

      const units = sum(L.cohorts.map((c) => c.count));
      const revenue = sum(L.cohorts.map((c) => c.count * c.price(m)));
      const subUnits = L.cohorts[0]?.sub ? sum(L.cohorts.map((c) => c.count * c.sub!(m))) : undefined;
      if (L.billing === 'monthly') cash = revenue;
      retainerHours += units * L.hoursPerUnitMonthly;
      if (L.isAccount) for (const c of L.cohorts) if (c.count > EPS) largestUnitARR = Math.max(largestUnitARR, c.price(m) * 12);
      rows[L.ref] = mkRow(L.ref, L.recurring, revenue, cash, L.channel, units, subUnits !== undefined ? { subUnits } : {});
    }

    // ── services, capped by billable capacity ──
    let people = sv.capacity.billablePeople;
    for (const [k, v] of sortedHires) if (k <= label) people += v;
    people = Math.max(0, people);
    const allHours = people * sv.capacity.hoursPerPersonMonthly;
    const available = allHours * sv.capacity.targetUtilisation;
    const retainerServed = Math.min(retainerHours, available);
    let remaining = available - retainerServed;
    let serviceDemand = 0, serviceServed = 0;
    for (const s of sv.lines) {
      const ref = `service:${s.id}`;
      const arr = arrivals.get(ref)![m];
      const demandHours = (at(s.engagementsPerMonth, m) + arr.total) * s.hoursPerEngagement;
      const served = Math.min(demandHours, remaining);
      remaining -= served;
      serviceDemand += demandHours;
      serviceServed += served;
      const servedEngagements = served / s.hoursPerEngagement;
      newUnits.set(ref, servedEngagements);
      // Fixed-price lines bill per engagement served; others bill hours at the blended rate.
      const revenue = s.pricePerEngagement !== undefined
        ? servedEngagements * P(s.pricePerEngagement, s.currency)
        : served * blended(s.hoursMix);
      const lag = s.paymentLagMonths || 0;
      if (m + lag < N) { cashSchedule[m + lag] += revenue; serviceCash.get(ref)![m + lag] += revenue; }
      rows[ref] = mkRow(ref, false, revenue, 0, s.channel, served / s.hoursPerEngagement, { demandHours, servedHours: served });
    }
    for (const s of sv.lines) rows[`service:${s.id}`].cash = serviceCash.get(`service:${s.id}`)![m];

    // ── cross-sell: schedule arrivals (lag >= 1, so never this month) ──
    for (const x of inputs.crossSell) {
      const units = (newUnits.get(x.from) || 0) * x.rate;
      const t = m + x.lagMonths;
      if (units <= 0 || t >= N) continue;
      const a = arrivals.get(x.to)![t];
      a.total += units;
      if (isRecurringRef(x.from) && isAccountRef(x.from)) a.fromRecurring += units;
    }

    // ── accounts holding two or more lines ──
    const aggSurvival = acctBefore > EPS ? acctAfter / acctBefore : 1;
    startingPool *= aggSurvival;
    for (const [ref, v] of pools) pools.set(ref, v * (ref === AGG ? aggSurvival : survival.get(ref) ?? 1));
    for (const [ref, v] of dupPools) dupPools.set(ref, v * (survival.get(ref) ?? 1));
    for (const ref of lineRefs(inputs)) {
      const arr = arrivals.get(ref)![m];
      if (arr.total <= 0) continue;
      if (isAccountRef(ref)) {
        // Converted into an account line: the client now holds two or more lines.
        // From another account line, the same client is also in that line's count.
        pools.set(ref, (pools.get(ref) || 0) + arr.total);
        dupPools.set(ref, (dupPools.get(ref) || 0) + arr.fromRecurring);
      } else if (arr.fromRecurring > 0) {
        // An account client bought a service or individual plan: multi-line, not a new account.
        pools.set(AGG, (pools.get(AGG) || 0) + arr.fromRecurring);
      }
    }

    const R = Object.values(rows);
    const tot = (k: LineKind, f: (l: LineMonth) => number) => sum(R.filter((l) => l.kind === k).map(f));
    const retainerClients = tot('retainer', (l) => l.units);
    const enterpriseAccounts = tot('enterprise', (l) => l.units);
    const platformAccounts = tot('platform', (l) => l.units);
    const distinctAccounts = Math.max(0, retainerClients + enterpriseAccounts + platformAccounts - sum([...dupPools.values()]));
    const multiLineAccounts = Math.min(distinctAccounts, startingPool + sum([...pools.values()]));

    const recurringRevenue = sum(R.filter((l) => l.recurring).map((l) => l.revenue));
    const nonRecurringRevenue = sum(R.filter((l) => !l.recurring).map((l) => l.revenue));
    const mrr = recurringRevenue;
    const row: MotionMonth = {
      index: m, month: label, lines: rows,
      recurringRevenue, nonRecurringRevenue, revenue: recurringRevenue + nonRecurringRevenue,
      cash: sum(R.filter((l) => l.kind !== 'service').map((l) => l.cash)) + cashSchedule[m],
      mrr, arr: mrr * 12, newMRR, expansionMRR, contractionMRR, churnMRR,
      direct: sum(R.map((l) => l.direct)), partner: sum(R.map((l) => l.partner)), partnerFees: sum(R.map((l) => l.partnerFees)),
      billablePeople: people, availableHours: available, retainerHours, retainerHoursShortfall: retainerHours - retainerServed,
      serviceDemandHours: serviceDemand, servedHours: retainerServed + serviceServed, unservedHours: serviceDemand - serviceServed,
      utilisation: allHours > 0 ? (retainerServed + serviceServed) / allHours : 0,
      deliveryCost: people * loadedCost,
      retainerClients, individualSubscribers: tot('individual', (l) => l.units),
      enterpriseAccounts, enterpriseSeats: tot('enterprise', (l) => l.subUnits || 0),
      platformAccounts, platformTenants: tot('platform', (l) => l.subUnits || 0), partners: tot('partner', (l) => l.units),
      multiLineAccounts, multiLineShare: distinctAccounts > EPS ? multiLineAccounts / distinctAccounts : 0,
      largestClientShareOfARR: mrr > 0 ? Math.min(1, largestUnitARR / (mrr * 12)) : 0,
      ttmMonths: 0, revenueTTM: 0, recurringRevenueTTM: 0, nonRecurringRevenueTTM: 0, cashTTM: 0, recurringShareTTM: 0, partnerShareTTM: 0,
      grr: null, nrr: null, arrGrowth: null,
    };

    const win = [...monthly.slice(Math.max(0, m - 11)), row];
    row.ttmMonths = win.length;
    row.revenueTTM = sum(win.map((w) => w.revenue));
    row.recurringRevenueTTM = sum(win.map((w) => w.recurringRevenue));
    row.nonRecurringRevenueTTM = sum(win.map((w) => w.nonRecurringRevenue));
    row.cashTTM = sum(win.map((w) => w.cash));
    row.recurringShareTTM = row.revenueTTM > 0 ? row.recurringRevenueTTM / row.revenueTTM : 0;
    row.partnerShareTTM = row.revenueTTM > 0 ? sum(win.map((w) => w.partner)) / row.revenueTTM : 0;
    if (m >= 11) {
      // Flow-based retention against MRR at the window start. Churn of accounts won
      // inside the window also counts, so GRR reads slightly low.
      const baseMRR = m === 11 ? openingMRR : monthly[m - 12].mrr;
      if (baseMRR > 0) {
        const lost = sum(win.map((w) => w.churnMRR + w.contractionMRR));
        const exp = sum(win.map((w) => w.expansionMRR));
        row.grr = (baseMRR - lost) / baseMRR;
        row.nrr = (baseMRR - lost + exp) / baseMRR;
        row.arrGrowth = row.arr / (baseMRR * 12) - 1;
      }
    }
    monthly.push(row);
  }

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
  let largest = last.largestClientShareOfARR;
  let top5 = 0;
  let source: ExitView['concentrationSource'] = 'model-estimate';
  let note = 'Estimated from the model: every client in a cohort is the same size (tier price, seats, tenants). Real clients vary, so this understates concentration. Pass knownLargestAccountsARR for a true figure.';
  if (inputs.knownLargestAccountsARR && inputs.knownLargestAccountsARR.length) {
    const k = inputs.knownLargestAccountsARR.map((p) => P(p, undefined)).sort((a, b) => b - a);
    largest = last.arr > 0 ? k[0] / last.arr : 0;
    top5 = last.arr > 0 ? sum(k.slice(0, 5)) / last.arr : 0;
    source = 'known';
    note = 'From knownLargestAccountsARR against modelled ARR.';
  } else if (last.arr > 0) {
    const buckets: Array<[number, number]> = [];
    for (const L of lines) if (L.isAccount) for (const c of L.cohorts) if (c.count > EPS) buckets.push([c.price(N - 1) * 12, c.count]);
    buckets.sort((a, b) => b[0] - a[0]);
    let left = 5;
    for (const [v, n] of buckets) { const take = Math.min(n, left); top5 += take * v; left -= take; if (left <= EPS) break; }
    top5 = Math.min(1, top5 / last.arr);
  }

  return {
    reportingCurrency: rep,
    label: inputs.label,
    monthly,
    years,
    exit: {
      month: last.month, arr: last.arr, revenueTTM: last.revenueTTM, cashTTM: last.cashTTM,
      recurringShareTTM: last.recurringShareTTM, grr: last.grr, nrr: last.nrr, arrGrowth: last.arrGrowth,
      largestClientShareOfARR: largest, top5ShareOfARR: top5, concentrationSource: source, concentrationNote: note,
      multiLineShare: last.multiLineShare,
    },
    gates: checkGates({ monthly }, inputs.gates, actuals, asOfMonth),
    opening: { mrr: openingMRR, arr: openingMRR * 12 },
  };
}

/** Read a gate's metric from the plan at month index i (whole business, or one line). */
function gateValue(monthly: MotionMonth[], i: number, g: Gate): number | null {
  const row = monthly[i];
  if (!g.line) {
    const v = (row as unknown as Record<string, unknown>)[g.metric];
    return typeof v === 'number' ? v : null;
  }
  const l = row.lines[g.line];
  if (!l) return null;
  const win = monthly.slice(Math.max(0, i - 11), i + 1).map((r) => r.lines[g.line!]);
  switch (g.metric) {
    case 'revenue': return l.revenue;
    case 'mrr': return l.mrr;
    case 'arr': return l.mrr * 12;
    case 'cash': return l.cash;
    case 'units': return l.units;
    case 'subUnits': return l.subUnits ?? null;
    case 'revenueTTM': return sum(win.map((x) => x.revenue));
    case 'cashTTM': return sum(win.map((x) => x.cash));
    default: return null;
  }
}

/**
 * Check dated gates against the plan and, where given, against actuals.
 * Can be called on its own later with fresh actuals, without re-running the model.
 * `asOfMonth` ('YYYY-MM'): gates on or before it with no actual are 'awaiting'; later ones are 'future'.
 */
export function checkGates(result: Pick<MotionResult, 'monthly'>, gates: Gate[], actuals: MotionActuals = {}, asOfMonth?: string): GateResult[] {
  const ok = (v: number, g: Gate) => (g.op === '>=' ? v >= g.target : v <= g.target);
  return gates.map((g) => {
    const i = result.monthly.findIndex((r) => r.month === g.month);
    const planValue = i < 0 ? null : gateValue(result.monthly, i, g);
    const planStatus: GateResult['planStatus'] = i < 0 ? 'out-of-horizon' : planValue !== null && ok(planValue, g) ? 'meets' : 'misses';
    const key = g.line ? `${g.line}.${g.metric}` : g.metric;
    const a = actuals[g.month]?.[key];
    const actualValue = typeof a === 'number' ? a : null;
    let actualStatus: GateResult['actualStatus'];
    if (actualValue !== null) actualStatus = ok(actualValue, g) ? 'pass' : 'miss';
    else actualStatus = asOfMonth && g.month <= asOfMonth ? 'awaiting' : 'future';
    return { ...g, planValue, planStatus, actualValue, actualStatus, triggered: actualStatus === 'miss' };
  });
}
