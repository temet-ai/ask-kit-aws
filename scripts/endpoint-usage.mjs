export const meta = {
  purpose:
    "Whether a SageMaker endpoint is still being called: Invocations, 4XX and 5XX errors summed per day from CloudWatch over a window the caller sets (default 30 days), for every dimension set that carries them: each production variant (EndpointName + VariantName), each inference component on the endpoint (InferenceComponentName), and any other set CloudWatch lists for the endpoint. It says what it checked; zero datapoints is reported as 'no invocations in the window', never as 'never called'.",
  params: {
    endpoint: "the endpoint name (required)",
    region: "the endpoint's region, optional (default: the CLI's default region; give it for any other)",
    days: "window in days, optional (default 30, at most 455)",
  },
  returns:
    "{endpoint, region, status, created, verdict, invocations, lastInvoked, window:{days, from, to}, series:[{dimensions, metric, total, points, first, last}], checked:{metrics, dimensionSets, sources}, notes}",
  example: 'await scripts.run("endpoint-usage", { endpoint: "my-endpoint", region: "eu-west-1", days: 90 })',
};

const METRICS = ["Invocations", "Invocation4XXErrors", "Invocation5XXErrors"];

export default async function ({ aws }, { endpoint, region, days = 30 } = {}) {
  if (!endpoint) throw new Error("endpoint is required");
  const window = Math.min(Math.max(Number(days) || 30, 1), 455);
  const reg = region ?? (await aws.homeRegion());
  const R = ["--region", reg];
  const notes = [];
  const sets = new Map(); // key -> {dimensions, source}
  const add = (dimensions, source) => {
    const key = JSON.stringify(Object.entries(dimensions).sort());
    if (!sets.has(key)) sets.set(key, { dimensions, source });
  };

  const [desc, comps] = await Promise.all([
    aws.json("sagemaker", "describe-endpoint", "--endpoint-name", endpoint, ...R).catch((e) => ({ error: e.message })),
    aws.json("sagemaker", "list-inference-components", "--endpoint-name-equals", endpoint, ...R).catch(() => null),
  ]);
  if (desc.error) notes.push(`describe-endpoint failed (${desc.error.slice(0, 160)}); checking the metrics CloudWatch lists for the name, and variant AllTraffic`);
  const variants = (desc.ProductionVariants ?? []).map((v) => v.VariantName);
  for (const v of variants.length ? variants : ["AllTraffic"]) add({ EndpointName: endpoint, VariantName: v }, desc.error ? "guess: the default variant name" : "describe-endpoint production variants");
  const components = (comps?.InferenceComponents ?? []).map((c) => c.InferenceComponentName);
  for (const c of components) add({ InferenceComponentName: c }, "list-inference-components");

  // What CloudWatch itself lists. ListMetrics only returns metrics with data in the last two weeks, so this adds sets; it never proves absence.
  for (const [name, value] of [["EndpointName", endpoint], ...components.map((c) => ["InferenceComponentName", c])]) {
    const lm = await aws.json("cloudwatch", "list-metrics", "--namespace", "AWS/SageMaker", "--metric-name", "Invocations", "--dimensions", `Name=${name},Value=${value}`, ...R).catch(() => null);
    for (const m of lm?.Metrics ?? []) add(Object.fromEntries((m.Dimensions ?? []).map((d) => [d.Name, d.Value])), "cloudwatch list-metrics");
  }

  const queries = [...sets.values()].flatMap((s) => METRICS.map((metric) => ({ namespace: "AWS/SageMaker", metric, dimensions: s.dimensions, stat: "Sum", source: s.source })));
  const end = new Date();
  const res = await aws.metrics(reg, queries, { days: window, period: 86400, end });
  const inv = res.filter((r) => r.metric === "Invocations");
  // Variant series include the inference components' traffic; take the larger of the two views to avoid double counting.
  const byVariant = inv.filter((r) => r.dimensions.VariantName).reduce((s, r) => s + r.total, 0);
  const byComponent = inv.filter((r) => r.dimensions.InferenceComponentName && !r.dimensions.EndpointName).reduce((s, r) => s + r.total, 0);
  const total = Math.max(byVariant, byComponent);
  const last = inv.map((r) => r.last).filter(Boolean).sort().at(-1) ?? null;
  const first = inv.map((r) => r.first).filter(Boolean).sort()[0] ?? null;
  const from = new Date(end.getTime() - window * 86400_000).toISOString().slice(0, 10);
  const created = desc.CreationTime ?? null;
  const gone = /Could not find endpoint/i.test(desc.error ?? "");
  const verdict = (gone ? "the endpoint does not exist now (describe-endpoint: not found); " : "") + (total > 0
    ? `called ${Math.round(total)} times in the last ${window} days (first ${String(first).slice(0, 10)}, last ${String(last).slice(0, 10)})`
    : `no invocations in any of the ${sets.size} dimension sets checked over the last ${window} days (${from} to ${end.toISOString().slice(0, 10)})${created && created > from ? `; it was created on ${String(created).slice(0, 10)}, inside the window` : ""}; older calls, if any, are outside the window`);
  if (desc.EndpointStatus && desc.EndpointStatus !== "InService") notes.push(`the endpoint is ${desc.EndpointStatus}`);
  return {
    endpoint,
    region: reg,
    status: desc.EndpointStatus ?? (gone ? "not found" : null),
    created,
    verdict,
    invocations: Math.round(total),
    lastInvoked: last,
    window: { days: window, from, to: end.toISOString().slice(0, 10), period: "1 day" },
    series: res.filter((r) => r.total > 0 || r.metric === "Invocations").map((r) => ({ metric: r.metric, dimensions: r.dimensions, total: r.total, points: r.points, first: r.first, last: r.last })),
    checked: { metrics: METRICS, dimensionSets: sets.size, sources: [...new Set([...sets.values()].map((s) => s.source))], variants, inferenceComponents: components },
    ...(notes.length ? { notes } : {}),
  };
}
