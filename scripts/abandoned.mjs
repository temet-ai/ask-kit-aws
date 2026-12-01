import { collect, kindList } from "../lib/inventory.mjs";
import { makePricing, round } from "../lib/pricing.mjs";

export const meta = {
  purpose:
    "Which resources in this account look abandoned, and what each costs a month: every running cost driver in every enabled region (EC2 instances, NAT gateways, unattached EBS volumes and volumes of stopped instances, unassociated Elastic IPs, SageMaker endpoints, notebooks and Studio apps, EKS clusters, RDS instances, OpenSearch domains and serverless collections, load balancers, Bedrock provisioned throughput), each with the activity signal checked (CloudWatch metric, statistic and window, or the state that makes it idle), a monthly on-demand estimate with its basis, owner-like tags, and for the costliest candidates who created it from CloudTrail when that is inside 90 days. It never calls anything unused without naming the signal and window.",
  params: {
    regions: "comma-separated regions, optional (default: all enabled)",
    days: "activity window in days, optional (default 30)",
    creators: "how many of the costliest candidates to look up in CloudTrail, optional (default 5; 0 for none; lookups stop 35 s into the run)",
    all: "true to return active resources too, not only candidates",
    kinds: "comma-separated kinds to limit to, optional",
    wait: "seconds to wait for the listing before judging what has finished, optional (default 25); the rest keeps loading and a second run includes it",
  },
  returns:
    "{account, window:{days, from, to}, regions, summary:{resources, candidates, candidateMonthly, byVerdict}, candidates:[{kind, region, id, name, state, verdict, signal:{metric, stat, value, points, window}|{state}, monthly, priceBasis, created, creator?, ownerTags}], active?, notes, checked, pending?:{<kind>:[region]}}",
  example: 'await scripts.run("abandoned", { days: 30 })',
};

const DRIVERS = ["ec2-instance", "ebs-volume", "elastic-ip", "nat-gateway", "sagemaker-endpoint", "sagemaker-notebook", "sagemaker-app", "eks-cluster", "rds-instance", "opensearch-domain", "opensearch-serverless-collection", "load-balancer", "classic-load-balancer", "bedrock-provisioned-throughput"];
const OWNER_TAG = /owner|creat|team|project|contact|email|user|stack-name|cost.?cent|purpose|env/i;
const lbDim = (arn) => String(arn).split(":loadbalancer/")[1] ?? null;

/** The CloudWatch query that tells whether a row is used, or null. sparse: the metric is only reported when there is activity. */
export function signalFor(r) {
  switch (r.kind) {
    case "ec2-instance":
      return r.state === "running" ? [
        { metric: "CPUUtilization", namespace: "AWS/EC2", dimensions: { InstanceId: r.id }, stat: "Average", use: "maxDaily" },
        { metric: "NetworkIn", namespace: "AWS/EC2", dimensions: { InstanceId: r.id }, stat: "Sum", use: "total" },
        { metric: "NetworkOut", namespace: "AWS/EC2", dimensions: { InstanceId: r.id }, stat: "Sum", use: "total" },
      ] : null;
    case "nat-gateway":
      return [{ metric: "BytesOutToDestination", namespace: "AWS/NATGateway", dimensions: { NatGatewayId: r.id }, stat: "Sum", use: "total" }];
    case "rds-instance":
      return r.state === "available" ? [{ metric: "DatabaseConnections", namespace: "AWS/RDS", dimensions: { DBInstanceIdentifier: r.id }, stat: "Maximum", use: "max" }] : null;
    case "load-balancer": {
      const d = lbDim(r.id);
      if (r.type === "application") return [{ metric: "RequestCount", namespace: "AWS/ApplicationELB", dimensions: { LoadBalancer: d }, stat: "Sum", use: "total", sparse: true }];
      if (r.type === "network") return [{ metric: "NewFlowCount", namespace: "AWS/NetworkELB", dimensions: { LoadBalancer: d }, stat: "Sum", use: "total", sparse: true }];
      return null;
    }
    case "classic-load-balancer":
      return [{ metric: "RequestCount", namespace: "AWS/ELB", dimensions: { LoadBalancerName: r.name }, stat: "Sum", use: "total", sparse: true }];
    case "opensearch-serverless-collection":
      return r.account ? [{ metric: "2xx", namespace: "AWS/AOSS", dimensions: { ClientId: r.account, CollectionId: r.id, CollectionName: r.name }, stat: "Sum", use: "total", sparse: true }] : null;
    case "opensearch-domain":
      return r.account ? [{ metric: "OpenSearchRequests", namespace: "AWS/ES", dimensions: { DomainName: r.name, ClientId: r.account }, stat: "Sum", use: "total" }] : null;
    case "sagemaker-endpoint":
      return [
        ...(r.variants?.length ? r.variants : ["AllTraffic"]).map((v) => ({ metric: "Invocations", namespace: "AWS/SageMaker", dimensions: { EndpointName: r.name, VariantName: v }, stat: "Sum", use: "total", sparse: true })),
        ...(r.components ?? []).map((c) => ({ metric: "Invocations", namespace: "AWS/SageMaker", dimensions: { InferenceComponentName: c }, stat: "Sum", use: "total", sparse: true })),
      ];
    default:
      return null;
  }
}

const fmtBytes = (b) => (b >= 1e9 ? `${round(b / 1e9, 2)} GB` : b >= 1e6 ? `${round(b / 1e6, 1)} MB` : `${Math.round(b)} B`);

/** Decide a row's verdict from its state and measured signals. Returns {verdict, signal}. */
export function judge(r, measured, { days, instanceStates = {} } = {}) {
  const w = `${days} days`;
  switch (r.kind) {
    case "ebs-volume":
      if (r.state === "unattached") return { verdict: "unattached", signal: { state: "available (attached to nothing)", created: r.created } };
      if (instanceStates[r.attachedTo] === "stopped") return { verdict: "stopped-owner", signal: { state: `attached to stopped instance ${r.attachedTo}` } };
      return { verdict: "in-use", signal: { state: `attached to ${r.attachedTo}` } };
    case "elastic-ip":
      return r.state === "unassociated" ? { verdict: "unassociated", signal: { state: "not associated with an instance or interface" } } : { verdict: "in-use", signal: { state: `associated with ${r.attachedTo}` } };
    case "ec2-instance":
      if (r.state === "stopped") return { verdict: "stopped", signal: { state: `stopped${r.stoppedAt ? ` since ${r.stoppedAt.slice(0, 10)}` : ""}` } };
      break;
    case "rds-instance":
      if (r.state === "stopped") return { verdict: "stopped", signal: { state: "stopped" } };
      break;
    case "sagemaker-notebook":
      return r.state === "InService" ? { verdict: "running-no-signal", signal: { state: "InService", note: "no activity metric; last modified " + String(r.modified ?? "?").slice(0, 10) } } : { verdict: "stopped", signal: { state: r.state } };
    case "sagemaker-app":
      if (r.lastActivity) {
        const idleDays = Math.floor((Date.now() - Date.parse(r.lastActivity)) / 86400_000);
        return { verdict: idleDays >= days ? "idle" : "active", signal: { metric: "LastUserActivityTimestamp", value: r.lastActivity, note: `${idleDays} days since the last user activity` } };
      }
      return { verdict: "running-no-signal", signal: { state: r.state, note: "describe-app gave no last user activity" } };
    case "eks-cluster":
      if (r.nodegroups === 0 && r.fargateProfiles === 0) return { verdict: "idle", signal: { state: "no managed node groups and no Fargate profiles: a control plane with nothing to run on (self-managed nodes would show as EC2 instances)" } };
      return { verdict: "running-no-signal", signal: { state: `${r.nodegroups ?? "?"} node groups, ${r.fargateProfiles ?? "?"} Fargate profiles`, note: "no activity metric checked for the control plane" } };
    case "bedrock-provisioned-throughput":
      return { verdict: "running-no-signal", signal: { state: r.state, note: "no activity metric checked; provisioned throughput is billed per model unit-hour" } };
  }
  const q = measured ?? [];
  if (!q.length) return { verdict: "running-no-signal", signal: { state: r.state, note: "no activity metric for this kind" } };
  const get = (m) => q.find((x) => x.metric === m);
  if (r.kind === "ec2-instance") {
    const cpu = get("CPUUtilization");
    const net = (get("NetworkIn")?.total ?? 0) + (get("NetworkOut")?.total ?? 0);
    if (!cpu?.points) return { verdict: "unknown", signal: { metric: "CPUUtilization", window: w, points: 0, note: "no datapoints" } };
    const idle = cpu.max < 2 && net < 1e9;
    return { verdict: idle ? "idle" : "active", signal: { metric: "CPUUtilization daily average, NetworkIn+NetworkOut", stat: "max daily average, sum", value: `CPU at most ${round(cpu.max, 2)}%, network ${fmtBytes(net)}`, window: w, rule: "idle when CPU stays under 2% every day and network under 1 GB" } };
  }
  const total = q.reduce((s, x) => s + (x.use === "max" ? 0 : x.total), 0);
  const max = Math.max(...q.map((x) => x.max ?? 0));
  const points = q.reduce((s, x) => s + x.points, 0);
  const sparse = q.every((x) => x.sparse);
  const m = q[0];
  if (!points && !sparse) return { verdict: "unknown", signal: { metric: m.metric, window: w, points: 0, note: "no datapoints, so this signal says nothing" } };
  const value = m.use === "max" ? max : total;
  return {
    verdict: value > 0 ? "active" : "idle",
    signal: { metric: m.metric, stat: m.use === "max" ? "Maximum" : "Sum", value: m.metric.startsWith("Bytes") ? fmtBytes(value) : round(value, 2), points, window: w, dimensionSets: q.length, ...(sparse && !points ? { note: "this metric is reported only when there is traffic: no datapoints means none" } : {}) },
  };
}

const CANDIDATE = new Set(["idle", "unattached", "unassociated", "stopped", "stopped-owner", "running-no-signal", "unknown"]);

export default async function ({ aws }, { regions, days = 30, creators = 5, all = false, kinds, wait = 25 } = {}) {
  const started = Date.now();
  const window = Math.min(Math.max(Number(days) || 30, 1), 455);
  const want = kindList(kinds)?.filter((k) => DRIVERS.includes(k)) ?? DRIVERS;
  const [{ account }, got] = await Promise.all([aws.account(), collect(aws, { kinds: [...new Set([...want, ...(want.includes("ebs-volume") ? ["ec2-instance"] : [])])], regions: kindList(regions) ?? undefined, waitMs: Number(wait) * 1000 })]);
  let rows = got.rows.filter((r) => want.includes(r.kind));
  // Only what is charged while it sits there.
  rows = rows.filter((r) => !(r.kind === "sagemaker-app" && (r.state !== "InService" || /^(JupyterServer)$/.test(r.type))) && !(r.kind === "ebs-volume" && r.state === "deleting"));
  const instanceStates = Object.fromEntries(got.rows.filter((r) => r.kind === "ec2-instance").map((r) => [r.id, r.state]));

  // Detail that pricing and signals need: endpoint variants, instance counts and types; app instance types and activity.
  await Promise.all(
    rows.map(async (r) => {
      const R = ["--region", r.region];
      if (r.kind === "sagemaker-endpoint") {
        const m = (key, ...a) => aws.memo(`${key}|${r.region}|${r.name}`, () => aws.json(...a, ...R).catch(() => null));
        const [d, comps] = await Promise.all([m("ep", "sagemaker", "describe-endpoint", "--endpoint-name", r.name), m("ics", "sagemaker", "list-inference-components", "--endpoint-name-equals", r.name)]);
        const cfg = d?.EndpointConfigName ? await m("epc", "sagemaker", "describe-endpoint-config", "--endpoint-config-name", d.EndpointConfigName) : null;
        r.variants = (d?.ProductionVariants ?? []).map((v) => v.VariantName);
        r.components = (comps?.InferenceComponents ?? []).map((c) => c.InferenceComponentName);
        r.instances = (d?.ProductionVariants ?? [])
          .map((v) => {
            const c = (cfg?.ProductionVariants ?? []).find((x) => x.VariantName === v.VariantName) ?? {};
            return c.InstanceType ? { type: c.InstanceType, count: v.CurrentInstanceCount ?? c.InitialInstanceCount ?? 1 } : null;
          })
          .filter(Boolean);
      }
      if (r.kind === "sagemaker-app") {
        const [domain, owner, type, name] = r.id.split("/");
        const d = await aws.memo(`app|${r.region}|${r.id}`, () => aws.json("sagemaker", "describe-app", "--domain-id", domain, ...(owner !== "-" ? (r.ownerIsSpace ? ["--space-name", owner] : ["--user-profile-name", owner]) : []), "--app-type", type, "--app-name", name, ...R).catch(() => null));
        r.instanceType = d?.ResourceSpec?.InstanceType ?? null;
        r.lastActivity = d?.LastUserActivityTimestamp ?? null;
      }
      if (r.kind === "opensearch-domain" || r.kind === "opensearch-serverless-collection") r.account = account;
    }),
  );

  // Signals: one GetMetricData batch per region.
  const end = new Date();
  const measured = new Map();
  const byRegion = {};
  for (const r of rows) {
    const qs = signalFor(r);
    if (qs) for (const q of qs) (byRegion[r.region] ??= []).push({ ...q, row: `${r.kind}|${r.region}|${r.id}` });
  }
  // OpenSearch Serverless bills OCUs per account and region, shared by its collections: measure them.
  for (const region of new Set(rows.filter((r) => r.kind === "opensearch-serverless-collection").map((r) => r.region))) {
    for (const metric of ["IndexingOCU", "SearchOCU"]) (byRegion[region] ??= []).push({ metric, namespace: "AWS/AOSS", dimensions: { ClientId: account }, stat: "Average", use: "mean", row: `aoss-ocu|${region}` });
  }
  const metricErrors = [];
  await Promise.all(
    Object.entries(byRegion).map(async ([region, qs]) => {
      try {
        const res = await aws.metrics(region, qs.map(({ row, ...q }) => q), { days: window, period: 86400, end });
        res.forEach((x, i) => {
          const key = qs[i].row;
          measured.set(key, [...(measured.get(key) ?? []), { ...x, use: qs[i].use, sparse: !!qs[i].sparse }]);
        });
      } catch (e) {
        metricErrors.push({ region, error: String(e.message).slice(0, 200) });
      }
    }),
  );

  const basePrice = makePricing(aws);
  const aossCount = {};
  for (const r of rows) if (r.kind === "opensearch-serverless-collection") aossCount[r.region] = (aossCount[r.region] ?? 0) + 1;
  const price = async (r) => {
    if (r.kind !== "opensearch-serverless-collection") return basePrice(r);
    const ocu = measured.get(`aoss-ocu|${r.region}`) ?? [];
    const mean = (m) => {
      const x = ocu.find((y) => y.metric === m);
      return x?.points ? x.total / x.points : null;
    };
    const idx = mean("IndexingOCU");
    const search = mean("SearchOCU");
    if (idx == null && search == null) return basePrice(r);
    const n = aossCount[r.region];
    const ocus = (idx ?? 0) + (search ?? 0);
    return { monthly: round((ocus * 0.24 * 730) / n), source: "cloudwatch-ocu x list-price-us-east-1", basis: `a 1/${n} share of the ${round(ocus, 2)} OCUs this account ran in ${r.region} (IndexingOCU ${round(idx ?? 0, 2)} + SearchOCU ${round(search ?? 0, 2)}, daily averages over the window) at 0.24 per OCU-hour; deleting one collection saves nothing until all in the region are gone` };
  };
  const judged = await Promise.all(
    rows.map(async (r) => {
      const { verdict, signal } = judge(r, measured.get(`${r.kind}|${r.region}|${r.id}`), { days: window, instanceStates });
      const p = r.kind === "sagemaker-app" ? (r.instanceType && r.instanceType !== "system" ? await price({ ...r, kind: "sagemaker-notebook", type: r.instanceType, state: "InService" }) : { monthly: 0, basis: "system instance, not charged" }) : r.kind === "bedrock-provisioned-throughput" ? { monthly: null, why: "provisioned throughput is priced per model and commitment: see Cost Explorer" } : await price(r);
      const ownerTags = Object.fromEntries(Object.entries(r.tags ?? {}).filter(([k]) => OWNER_TAG.test(k)).slice(0, 6));
      return {
        kind: r.kind,
        region: r.region,
        id: r.id,
        ...(r.name && r.name !== r.id ? { name: r.name } : {}),
        state: r.state,
        ...(r.type ? { type: r.type } : {}),
        verdict,
        signal,
        monthly: p.monthly,
        priceBasis: p.basis ?? p.why ?? null,
        ...(p.source ? { priceSource: p.source } : {}),
        created: r.created ?? null,
        ...(Object.keys(ownerTags).length ? { ownerTags } : {}),
        ...(r.arn ? { arn: r.arn } : {}),
      };
    }),
  );

  const candidates = judged.filter((x) => CANDIDATE.has(x.verdict) && x.monthly !== 0).sort((a, b) => (b.monthly ?? -1) - (a.monthly ?? -1));
  // Creators of the costliest candidates, a few lookups per region at a time (CloudTrail allows 2 per second per region).
  const look = candidates.slice(0, Math.max(0, Number(creators) || 0));
  const perRegion = {};
  for (const c of look) (perRegion[c.region] ??= []).push(c);
  await Promise.all(
    Object.entries(perRegion).map(async ([region, cs]) => {
      for (const c of cs) {
        if (Date.now() - started > 35_000) {
          c.creator = { note: "not looked up: the time for this run was used up; run who-created for it" };
          continue;
        }
        let evs = [];
        for (const v of [c.id, c.arn].filter(Boolean)) {
          evs = await aws.memo(`trail|${region}|${v}`, () => aws.trail(region, { attr: "ResourceName", value: v, days: 90, max: 200 })).catch(() => []);
          if (evs.length) break;
        }
        const made = evs.filter((e) => !e.error && /^(Create|Run|Allocate|Launch|Register)/.test(e.event ?? "") && !/Tag/.test(e.event)).sort((a, b) => (String(a.time) < String(b.time) ? -1 : 1))[0];
        c.creator = made ? { by: made.arn ?? made.user, at: made.time, event: made.event } : { note: `no create event in CloudTrail's 90 days (${evs.length} other events)${c.created ? `; created ${String(c.created).slice(0, 10)}` : ""}` };
        if (evs.length) c.lastEvent = { at: evs.map((e) => e.time).sort().at(-1), event: evs.sort((a, b) => (String(a.time) < String(b.time) ? 1 : -1))[0].event };
      }
    }),
  );

  const byVerdict = {};
  for (const x of judged) byVerdict[x.verdict] = (byVerdict[x.verdict] ?? 0) + 1;
  const notes = [
    "monthly is an on-demand list-price estimate of what the resource costs while it stays as it is (730 hours), not the bill; data transfer, storage and requests are extra unless the basis says otherwise",
    "running-no-signal means it runs and costs, and no activity metric was checked: look at it before calling it unused",
  ];
  if (got.errors.length) notes.push(`${got.errors.length} list calls failed (see errors)`);
  if (Object.keys(got.pending).length) notes.push(`not finished after ${wait}s: the kinds and regions under pending were not judged and are still loading. Run the same script again in this session to include them; finished calls are reused for 10 minutes`);
  return {
    account,
    window: { days: window, from: new Date(end.getTime() - window * 86400_000).toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) },
    regions: got.regions.length,
    summary: { resources: judged.length, candidates: candidates.length, candidateMonthly: round(candidates.reduce((s, c) => s + (c.monthly ?? 0), 0)), byVerdict },
    candidates,
    ...(all ? { active: judged.filter((x) => !candidates.includes(x)) } : {}),
    notes,
    checked: { kinds: want, signals: "CloudWatch GetMetricData, one value per day over the window", creatorsLookedUp: look.length },
    ...(Object.keys(got.pending).length ? { pending: got.pending } : {}),
    ...(got.errors.length || metricErrors.length ? { errors: [...got.errors.slice(0, 20), ...metricErrors] } : {}),
  };
}
