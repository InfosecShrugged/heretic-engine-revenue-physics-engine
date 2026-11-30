# Revenue motion model (services + recurring)

`computeModel` (`src/engine/core.ts`) models one SaaS ARR line. Many security businesses sell a mix: retainers, subscriptions, a platform priced per tenant, and billable services, through direct and partner channels, with clients moving from one line to another. `computeRevenueMotion` (`src/engine/motion.ts`) models that mix.

It is a separate module. `computeModel` and its golden tests are unchanged, and nothing in the UI calls the new model yet.

## What it models

| # | Need | How |
|---|---|---|
| 1 | Several revenue lines, recurring or not | Retainers, subscriptions and platforms are recurring and make up MRR/ARR. Services are non-recurring: they count as revenue and cash, **never** as ARR. |
| 2 | Retainers by tier | Each tier has its own price, term, billing (`upfront` or `monthly`), starting clients, new clients per month, renewal rate at term end, and included hours with a utilisation rate. Any number of tiers; prices are inputs. |
| 3 | Subscriptions per segment | `individual` or `enterprise` segments, each with price per seat, seats per account, monthly churn and monthly seat expansion. |
| 4 | Platform priced per tenant | Price per tenant, tenants per new account, tenant growth inside existing accounts, account churn. |
| 5 | Services capacity | Billable people (with hires by month), hours per person, target utilisation, optional loaded cost. Retainer hours used are served first, then service lines in the order listed. Demand above capacity is reported as unserved; it earns nothing. |
| 6 | Channel split | Each line has a direct share and a partner fee on partner-sourced revenue. |
| 7 | Cross-sell | Rules convert units of one line into new units of another after a lag of at least a month (for example 15% of served incidents become core retainer clients two months later). Conversions from a recurring line count as expansion MRR, not new logos. The model reports the share of accounts that hold two or more lines. |
| 8 | Gates | Dated targets on any monthly metric, each with an "if missed" action. Checked against the plan and against actuals; a missed actual sets `triggered`. `checkGates` re-checks later actuals without re-running the model. |
| 9 | Exit view | ARR, trailing revenue and cash, recurring share, GRR, NRR, ARR growth, top-client and top-5 concentration, multi-line share. |

Recognised revenue and cash are separate series. Upfront retainers collect a full term at signature and at each renewal; services can be collected with a payment lag.

## Running it headless

```bash
npm run motion -- samples/motion-fictional.json            # summary table
npm run motion -- /path/outside/repo/inputs.json --json    # full result
npm run motion -- inputs.json --actuals actuals.json --as-of 2028-06
OPPTYCON_MOTION_INPUTS=/path/outside/repo/inputs.json npm run motion
```

Needs Node 22.18 or later (the runner loads the TypeScript engine directly).

**Real company data never goes in this repo.** The runner refuses an inputs, actuals or output path inside the repository, except the fictional files in `samples/`, and `.gitignore` blocks `*.private.json`, `*.local.json`, `private/`, `inputs/` and `actuals/`. Keep real inputs in the company's own private storage and point the runner at them.

The inputs format is the `MotionInputs` type in `src/engine/motion.ts`; `samples/motion-fictional.json` is a complete example with invented numbers. Actuals are keyed by month and metric:

```json
{ "2028-06": { "arr": 1900000, "unservedHours": 40 } }
```

Gate metrics: `mrr`, `arr`, `revenueTTM`, `recurringRevenueTTM`, `nonRecurringRevenueTTM`, `cashTTM`, `recurringShareTTM`, `grr`, `nrr`, `arrGrowth`, `retainerClients`, `enterpriseAccounts`, `platformTenants`, `multiLineShare`, `utilisation`, `unservedHours`, `partnerShareTTM`. Shares are fractions (0.6 = 60%).

## Assumptions and limits

- Counts are expected values and stay fractional.
- Starting retainer clients have their renewal dates spread evenly across one term.
- Subscriptions and platforms bill monthly (cash = revenue). Only retainers support upfront billing.
- Retainer hours beyond what is included (overage) are not modelled; unused included hours earn nothing extra.
- GRR and NRR are flow-based over the trailing 12 months, against MRR at the start of the window. Churn of accounts won inside the window also counts, so GRR reads slightly low. Both are `null` until 12 months of history exist.
- Concentration without `knownTopAccountsAnnual` assumes every account in a line is the average size, which understates it. Pass the real largest accounts (from the private inputs file) for a true figure.
- Multi-line share counts organisations holding a recurring line (retainer, enterprise subscription, platform). Individual subscribers are not counted as accounts.
- Monthly series inputs take a number (every month) or an array per month; a short array repeats its last value.
