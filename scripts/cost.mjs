import { round } from "../lib/pricing.mjs";

export const meta = {
  purpose:
    "What this account cost, from Cost Explorer: each month's total and the top services (or regions, linked accounts, usage types), for the last full month by default, the last N months, this year (year: true) or a date range; and the budgets with their limit, actual and forecast spend, how much of the limit is used and their alert thresholds. Cost Explorer charges USD 0.01 per request: this makes one request (plus one per extra page), and none with spend: false.",
  params: {
    months: "full months back, optional (default 1: last month)",
    year: "true for every month of this year so far, optional",
    from: "start date YYYY-MM-DD, optional (with to)",
    to: "end date YYYY-MM-DD, exclusive, optional",
    by: "SERVICE (default), REGION, LINKED_ACCOUNT, USAGE_TYPE or RECORD_TYPE",
    metric: "UnblendedCost (default), AmortizedCost, NetUnblendedCost, BlendedCost",
    top: "groups per month, optional (default 12)",
    service: "limit to one service as Cost Explorer names it (\"Amazon SageMaker\"), optional; with by: USAGE_TYPE it shows what in that service costs",
    region: "limit to one region (eu-west-1), optional",
    spend: "false to skip Cost Explorer (budgets only, no charge)",
    budgets: "false to skip budgets",
  },
  returns:
    "{range:{from, to}, metric, by, service?, region?, currency, requests:{costExplorer, usd}, months:[{month, total, estimated, top:[{key, amount}], rest}], totals:[{key, amount}], budgets:[{name, type, timeUnit, limit, actual, forecast, usedPct, forecastPct, thresholds:[{type, threshold, comparison}]}]}",
  example: 'await scripts.run("cost", { year: true })',
};

const ymd = (d) => d.toISOString().slice(0, 10);

export function range({ months = 1, year = false, from, to } = {}, now = new Date()) {
  if (from) return { from, to: to ?? ymd(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))) };
  const firstOfThis = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  if (year) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    return { from: ymd(start), to: ymd(end) };
  }
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - Number(months), 1));
  return { from: ymd(start), to: ymd(firstOfThis) };
}

/** Reduce ResultsByTime pages into months and totals. */
export function summarise(results, { top = 12 } = {}) {
  const totals = new Map();
  let currency = null;
  const months = results.map((r) => {
    const groups = (r.Groups ?? []).map((g) => {
      const m = Object.values(g.Metrics ?? {})[0] ?? {};
      currency ??= m.Unit ?? null;
      return { key: g.Keys?.join(" / ") ?? "?", amount: Number(m.Amount ?? 0) };
    });
    let total = groups.reduce((s, g) => s + g.amount, 0);
    if (!groups.length) {
      const m = Object.values(r.Total ?? {})[0] ?? {};
      currency ??= m.Unit ?? null;
      total = Number(m.Amount ?? 0);
    }
    for (const g of groups) totals.set(g.key, (totals.get(g.key) ?? 0) + g.amount);
    groups.sort((a, b) => b.amount - a.amount);
    const shown = groups.slice(0, top).filter((g) => Math.abs(g.amount) >= 0.005);
    return {
      month: String(r.TimePeriod?.Start ?? "").slice(0, 7),
      from: r.TimePeriod?.Start,
      to: r.TimePeriod?.End,
      total: round(total),
      estimated: !!r.Estimated,
      top: shown.map((g) => ({ key: g.key, amount: round(g.amount) })),
      rest: round(groups.slice(top).reduce((s, g) => s + g.amount, 0)),
    };
  });
  const tot = [...totals].map(([key, amount]) => ({ key, amount: round(amount) })).filter((x) => Math.abs(x.amount) >= 0.005).sort((a, b) => b.amount - a.amount);
  return { months, totals: tot.slice(0, top * 2), currency };
}

export function budgetRows(budgets, notifications = {}) {
  return (budgets ?? []).map((b) => {
    const limit = Number(b.BudgetLimit?.Amount ?? NaN);
    const actual = Number(b.CalculatedSpend?.ActualSpend?.Amount ?? NaN);
    const forecast = Number(b.CalculatedSpend?.ForecastedSpend?.Amount ?? NaN);
    const pct = (x) => (Number.isFinite(x) && limit > 0 ? round((100 * x) / limit, 1) : null);
    return {
      name: b.BudgetName,
      type: b.BudgetType,
      timeUnit: b.TimeUnit,
      limit: Number.isFinite(limit) ? limit : null,
      unit: b.BudgetLimit?.Unit ?? null,
      actual: Number.isFinite(actual) ? round(actual) : null,
      forecast: Number.isFinite(forecast) ? round(forecast) : null,
      usedPct: pct(actual),
      forecastPct: pct(forecast),
      period: b.TimePeriod ? { start: b.TimePeriod.Start, end: b.TimePeriod.End } : null,
      ...(notifications[b.BudgetName] ? { thresholds: notifications[b.BudgetName] } : {}),
    };
  });
}

export function filterFor({ service, region } = {}) {
  const parts = [];
  if (service) parts.push({ Dimensions: { Key: "SERVICE", Values: [String(service)] } });
  if (region) parts.push({ Dimensions: { Key: "REGION", Values: [String(region)] } });
  return parts.length === 0 ? null : parts.length === 1 ? parts[0] : { And: parts };
}

export default async function ({ aws }, { months = 1, year = false, from, to, by = "SERVICE", metric = "UnblendedCost", top = 12, service, region, spend = true, budgets = true } = {}) {
  const out = { metric, by, ...(service ? { service } : {}), ...(region ? { region } : {}) };
  const filter = filterFor({ service, region });
  let requests = 0;
  if (spend !== false) {
    const r = range({ months, year, from, to });
    out.range = r;
    const results = [];
    let token = null;
    do {
      const a = ["ce", "get-cost-and-usage", "--region", "us-east-1", "--time-period", `Start=${r.from},End=${r.to}`, "--granularity", "MONTHLY", "--metrics", metric, "--group-by", `Type=DIMENSION,Key=${by}`];
      if (filter) a.push("--filter", JSON.stringify(filter));
      if (token) a.push("--next-page-token", token);
      const j = await aws.json(...a);
      requests++;
      for (const x of j?.ResultsByTime ?? []) {
        const same = results.find((y) => y.TimePeriod?.Start === x.TimePeriod?.Start);
        if (same) same.Groups = [...(same.Groups ?? []), ...(x.Groups ?? [])];
        else results.push(x);
      }
      token = j?.NextPageToken ?? null;
    } while (token && requests < 10);
    Object.assign(out, summarise(results, { top }));
    out.requests = { costExplorer: requests, usd: round(requests * 0.01) };
  } else out.requests = { costExplorer: 0, usd: 0 };
  if (budgets !== false) {
    try {
      const { account } = await aws.account();
      const j = await aws.json("budgets", "describe-budgets", "--account-id", account, "--region", "us-east-1");
      const list = j?.Budgets ?? [];
      const notes = {};
      await Promise.all(
        list.slice(0, 20).map(async (b) => {
          const n = await aws.json("budgets", "describe-notifications-for-budget", "--account-id", account, "--budget-name", b.BudgetName, "--region", "us-east-1").catch(() => null);
          if (n?.Notifications) notes[b.BudgetName] = n.Notifications.map((x) => ({ type: x.NotificationType, threshold: x.Threshold, thresholdType: x.ThresholdType ?? "PERCENTAGE", comparison: x.ComparisonOperator, state: x.NotificationState ?? null }));
        }),
      );
      out.budgets = budgetRows(list, notes);
      if (!list.length) out.budgetsNote = "no budgets are set in this account";
    } catch (e) {
      out.budgets = { error: String(e.message ?? e).slice(0, 300) };
    }
  }
  return out;
}
