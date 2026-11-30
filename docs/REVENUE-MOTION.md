# Revenue motion model (services + recurring)

`computeModel` (`src/engine/core.ts`) models one SaaS ARR line. `computeRevenueMotion` (`src/engine/motion.ts`) models a firm that sells several lines at once, such as a cloud incident response firm with retainers, training subscriptions and a platform, plus services income that counts as cash, not ARR.

It is a separate module. `computeModel` and its golden tests are unchanged, and the UI does not call the new model yet.

- Inputs format: [`schema/model-inputs.schema.json`](../schema/model-inputs.schema.json) (JSON Schema 2020-12)
- Made-up sample: [`samples/model-inputs.sample.json`](../samples/model-inputs.sample.json)
- Runner: `scripts/run-model.mjs`, run as `npm run model`

## What it models

| Area | How |
|---|---|
| Revenue lines | Retainers, individual plans, enterprise plans, platforms and (by default) partner programs are recurring and make up MRR/ARR. Services are non-recurring: revenue and cash, **never** ARR. ARR and cash are reported separately. |
| Retainers | Tiers with price, client count, term in years, renewal rate at term end, billing (`upfront` or `monthly`), and included hours with a utilisation rate. Used hours load billable capacity. |
| Individual plans | `monthly` (price per month, monthly churn) or `yearly` (price per year, paid upfront, renewal rate at each anniversary). Optional `firstYearPrice`; the step up to the regular price shows as expansion. |
| Enterprise plans | Price per seat with whole-account volume discount tiers, seats per account, monthly churn and seat expansion. |
| Platform | Priced per tenant; tenant growth inside existing accounts is expansion; account churn takes the account's tenants with it. |
| Services capacity | Billable people (with hires by month), hours, target utilisation, optional loaded cost. Business, after-hours and advisory hourly rates; each service line bills its own mix of the three. A line can instead have a fixed `pricePerEngagement` (a price or range, in its own `currency`): revenue is engagements served × that price, and its hours still take up capacity. Retainer hours are served first, then service lines in the order listed. Demand above capacity is reported as unserved and earns nothing. |
| Price ranges | Any price can be a figure or `{ "low": …, "high": … }`; the model uses the midpoint. |
| Currency | Prices in USD or EUR (`inputCurrency`, or `currency` per line), converted to `reportingCurrency` at the fixed `exchangeRate.usdPerEur`. |
| Channel split | Direct share and partner fee per line. A partner program is priced as an annual program fee plus a fee per named client; its revenue is partner channel. |
| Cross-sell | Rules convert units of one line into another after a lag (e.g. 15% of served incidents become retainer clients two months later). From a client-account line, the conversion is expansion, not a new logo. Reports the share of client accounts on two or more lines. |
| Gates | Dated targets for the whole business or for one line, each with an "if missed" action, checked against plan and actuals. |
| Exit view | Gross and net retention, ARR growth, largest client's share of ARR (and top 5), recurring share of total revenue. |
| Emergency IR drivers | Optional on a service line: `incidentsPerMonth` and `acceptanceRate` (engagements = incidents × acceptance, used instead of `engagementsPerMonth`), and a `sourceSplit` across panel, partner, existing client and direct. Revenue is reported by source per line and per month; the line's `channel.directShare` must equal direct + existing client. |
| Variance (ranges) | Optional on a service line, off by default: a coefficient of variation (`variance.cv`), or low and high monthly engagement counts read as P10 and P90. The result then has `bands`: low (P10), expected and high (P90) revenue per quarter and per year, in total and per line. |
| Scenarios | `runScenarios` runs low, base and high from one file. Each scenario multiplies new-unit series, renewal rates and churn rates, and picks the low, mid or high end of every price range. Set them in `scenarios`; missing values use the engine defaults (low: new units ×0.8, renewal ×0.95, churn ×1.25, low prices; high: ×1.2, ×1.05, ×0.8, high prices). |
| Capacity squeeze | Each month lists the service lines that lost hours for lack of capacity, with the hours and the revenue lost (`squeeze`), plus any retainer-hours shortfall. |

## Running it

```bash
npm run model -- samples/model-inputs.sample.json             # summary: ARR, cash, gates, exit view
npm run model -- /path/outside/repo/inputs.json --json        # full monthly result as JSON
npm run model -- inputs.json --actuals actuals.json --as-of 2028-06
npm run model -- inputs.json --scenarios                     # low / base / high with the default adjustments
OPPTYCON_MODEL_INPUTS=/path/outside/repo/inputs.json npm run model
```

Needs Node 22.18 or later (the runner loads the TypeScript engine directly). The runner checks the file against the schema, then runs semantic checks (line references, hours mix sums to 1, terms in whole months), then the model.

**Real company data never goes in this repo.** The runner refuses an inputs, actuals or output path inside the repository, except the made-up files in `samples/`. `.gitignore` also blocks `*.private.json`, `*.local.json`, `private/`, `inputs/` and `actuals/`. Keep real inputs in a private store and point the runner at them.

Actuals are keyed by month. Business-wide metrics by name, per-line metrics as `<line ref>.<metric>`:

```json
{ "2028-06": { "arr": 1900000, "retainer:essential.units": 14 } }
```

Business gate metrics: `mrr`, `arr`, `cash`, `cashTTM`, `revenueTTM`, `recurringRevenueTTM`, `nonRecurringRevenueTTM`, `recurringShareTTM`, `grr`, `nrr`, `arrGrowth`, `retainerClients`, `individualSubscribers`, `enterpriseAccounts`, `enterpriseSeats`, `platformAccounts`, `platformTenants`, `partners`, `multiLineShare`, `largestClientShareOfARR`, `utilisation`, `unservedHours`, `partnerShareTTM`. Line gate metrics: `revenue`, `mrr`, `arr`, `cash`, `units`, `subUnits`, `revenueTTM`, `cashTTM`. Shares are fractions (0.6 = 60%).

## Assumptions and limits

- Counts are expected values and stay fractional.
- Opening clients on a term (retainers, yearly plans, partners) have renewal dates spread evenly across one term and pay the regular price.
- Volume discounts are whole-account tiers (every seat at the tier the account reaches), not graduated. All accounts that start in the same month have the same seat count.
- Enterprise plans and platforms bill monthly. Retainers, yearly plans and partner programs can bill upfront per term.
- Retainer hours beyond what is included (overage) are not modelled.
- GRR and NRR are flow-based over the trailing 12 months against MRR at the start of the window. Churn of accounts won inside the window also counts, so GRR reads slightly low. Both are `null` until 12 months of history exist.
- The largest client's share of ARR, without `knownLargestAccountsARR`, assumes every client in a cohort is the same size, which understates concentration.
- Client accounts for cross-sell share and concentration are retainer clients, enterprise accounts and platform accounts. Individual subscribers and partners are not counted as client accounts.
- The exchange rate is one fixed rate for the whole plan.
- Variance bands use a normal approximation on monthly engagement demand, with months and lines independent, clipped at zero and at the capacity left for that line. A spike on one line is assumed not to take hours from lines served after it, and cross-sell follows expected engagements only.
- The runner prints, after the exit view: the revenue range (when any line has variance), the capacity squeeze by month, revenue by incident source (when any line has a source split), and the scenarios side by side (when the file has `scenarios` or with `--scenarios`). `--json` keeps the base result at the top level and adds `scenarios` with each scenario's years, exit view and gates.
