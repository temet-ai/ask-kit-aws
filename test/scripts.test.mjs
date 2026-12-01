// Offline: each script over a made-up ACME account (123456789012) in two regions. The executor answers by "service op" and region.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { makeAws } from "../aws.mjs";
import { range, summarise, budgetRows, filterFor } from "../scripts/cost.mjs";
import { creatorOf, scanLogFiles } from "../scripts/who-created.mjs";
import { signalFor, judge } from "../scripts/abandoned.mjs";
import { onDemand } from "../lib/pricing.mjs";
import { stoppedAt } from "../lib/inventory.mjs";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "ask-kit-aws-scripts-"));
const ACCOUNT = "123456789012";
const run = async (name, aws, params) => (await import(`../scripts/${name}.mjs`)).default({ aws }, params);
const ok = (x) => ({ code: 0, out: JSON.stringify(x), err: "" });
const fail = (err) => ({ code: 254, out: "", err });
const regionOf = (args) => args[args.indexOf("--region") + 1] ?? null;
const arg = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

/** A fake aws: routes[`service op`] is an object, or fn(args, region) returning an object or {code,...}. */
function fake(routes, { settings = { AWS_REGIONS: "eu-west-1,us-east-1" }, metrics = () => [] } = {}) {
  const calls = [];
  const executor = async (args) => {
    calls.push(args);
    const key = `${args[0]} ${args[1]}`;
    if (key === "cloudwatch get-metric-data") {
      const qs = JSON.parse(fs.readFileSync(arg(args, "--metric-data-queries").replace("file://", ""), "utf8"));
      return ok({ MetricDataResults: qs.map((q) => ({ Id: q.Id, ...(metrics(q.MetricStat, regionOf(args)) ?? { Timestamps: [], Values: [] }) })) });
    }
    if (key === "sts get-caller-identity") return ok({ Account: ACCOUNT, Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/Admin/jo` });
    const r = routes[key];
    if (r === undefined) return ok({});
    const v = typeof r === "function" ? r(args, regionOf(args)) : r;
    return v && typeof v.code === "number" ? v : ok(v);
  };
  const aws = makeAws({ settings, executor, env: { PATH: "/usr/bin", ASK_KIT_AWS_STATE: STATE }, home: STATE });
  return { aws, calls };
}

test("credentials script writes a one-line answer", async () => {
  const { aws } = fake({}, { settings: { AWS_PROFILE: "lab" } });
  const r = await run("credentials", aws, {});
  assert.match(r.answer, /The kit uses profile lab and answers as arn:aws:sts::123456789012:assumed-role\/Admin\/jo/);
  assert.equal(r.kit.profile, "lab");
});

test("inventory counts every region, leaves default VPCs out of rows and sorts unavailable services from errors", async () => {
  const { aws } = fake({
    "ec2 describe-instances": (a, r) => ({ Reservations: r === "eu-west-1" ? [{ Instances: [{ InstanceId: "i-0aaa", InstanceType: "t3.micro", State: { Name: "running" }, LaunchTime: "2026-11-01T00:00:00Z", Tags: [{ Key: "Name", Value: "web" }] }, { InstanceId: "i-0bbb", InstanceType: "m5.large", State: { Name: "stopped" }, StateTransitionReason: "User initiated (2026-10-02 08:00:00 GMT)" }] }] : [] }),
    "ec2 describe-volumes": (a, r) => ({ Volumes: r === "us-east-1" ? [{ VolumeId: "vol-1", State: "available", Size: 100, VolumeType: "gp3", CreateTime: "2025-01-01T00:00:00Z" }] : [] }),
    "ec2 describe-vpcs": { Vpcs: [{ VpcId: "vpc-default", IsDefault: true }, { VpcId: "vpc-acme", IsDefault: false, State: "available" }] },
    "opensearchserverless list-collections": (a, r) => (r === "us-east-1" ? fail("Could not connect to the endpoint URL: https://aoss.us-east-1.amazonaws.com/") : { collectionSummaries: [] }),
    "rds describe-db-instances": (a, r) => (r === "eu-west-1" ? fail("An error occurred (AccessDenied) when calling DescribeDBInstances") : { DBInstances: [] }),
    "eks list-clusters": (a, r) => ({ clusters: r === "eu-west-1" ? ["acme-k8s"] : [] }),
    "eks describe-cluster": { cluster: { status: "ACTIVE", version: "1.31", createdAt: "2026-01-01T00:00:00Z", tags: { team: "data" } } },
    "eks list-nodegroups": { nodegroups: [] },
    "eks list-fargate-profiles": { fargateProfileNames: [] },
    "s3api list-buckets": { Buckets: [{ Name: "example-bucket", BucketRegion: "eu-west-1", CreationDate: "2024-01-01T00:00:00Z" }] },
  });
  const r = await run("inventory", aws, {});
  assert.deepEqual(r.regions, ["eu-west-1", "us-east-1"]);
  assert.deepEqual(r.counts, { "ec2-instance": 2, "ebs-volume": 1, vpc: 2, "eks-cluster": 1, "s3-bucket": 1 });
  assert.equal(r.defaultVpcs, 2);
  assert.deepEqual(r.byRegion["us-east-1"], { "ebs-volume": 1, vpc: 1 });
  assert.deepEqual(r.unavailable, { "opensearch-serverless-collection": ["us-east-1"] });
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].error, /AccessDenied/);
  const stopped = r.rows.find((x) => x.id === "i-0bbb");
  assert.equal(stopped.stoppedAt, "2026-10-02T08:00:00.000Z");
  assert.deepEqual(r.rows.find((x) => x.kind === "eks-cluster"), { kind: "eks-cluster", region: "eu-west-1", id: "acme-k8s", name: "acme-k8s", state: "ACTIVE", version: "1.31", created: "2026-01-01T00:00:00Z", nodegroups: 0, fargateProfiles: 0, tags: { team: "data" } });
  assert.equal(r.rows.find((x) => x.kind === "ebs-volume").state, "unattached");
  await assert.rejects(run("inventory", aws, { kinds: "ec2-instance,spaceship" }), /unknown kinds: spaceship/);
});

test("cost: ranges, summaries, budgets, one request per page", async () => {
  const now = new Date("2026-12-01T10:00:00Z");
  assert.deepEqual(range({}, now), { from: "2026-11-01", to: "2026-12-01" });
  assert.deepEqual(range({ months: 3 }, now), { from: "2026-09-01", to: "2026-12-01" });
  assert.deepEqual(range({ year: true }, now), { from: "2026-01-01", to: "2026-12-02" });
  assert.deepEqual(range({ from: "2026-02-01", to: "2026-03-01" }, now), { from: "2026-02-01", to: "2026-03-01" });
  assert.deepEqual(filterFor({ service: "Amazon SageMaker" }), { Dimensions: { Key: "SERVICE", Values: ["Amazon SageMaker"] } });
  assert.equal(filterFor({ service: "x", region: "eu-west-1" }).And.length, 2);
  assert.equal(filterFor({}), null);

  const month = (start, groups, estimated = false) => ({ TimePeriod: { Start: start, End: start }, Estimated: estimated, Groups: groups.map(([k, a]) => ({ Keys: [k], Metrics: { UnblendedCost: { Amount: String(a), Unit: "USD" } } })) });
  const s = summarise([month("2026-10-01", [["Amazon EC2", 100.123], ["Tax", 20], ["AWS KMS", 0.001]]), month("2026-11-01", [["Amazon EC2", 50], ["Amazon SageMaker", 300]], true)], { top: 1 });
  assert.equal(s.currency, "USD");
  assert.deepEqual(s.months.map((m) => [m.month, m.total, m.estimated, m.top, m.rest]), [["2026-10", 120.12, false, [{ key: "Amazon EC2", amount: 100.12 }], 20], ["2026-11", 350, true, [{ key: "Amazon SageMaker", amount: 300 }], 50]]);
  assert.deepEqual(s.totals.slice(0, 2), [{ key: "Amazon SageMaker", amount: 300 }, { key: "Amazon EC2", amount: 150.12 }]);

  const b = budgetRows([{ BudgetName: "monthly", BudgetType: "COST", TimeUnit: "MONTHLY", BudgetLimit: { Amount: "1000", Unit: "USD" }, CalculatedSpend: { ActualSpend: { Amount: "750.5" }, ForecastedSpend: { Amount: "1200" } } }], { monthly: [{ type: "ACTUAL", threshold: 80 }] });
  assert.deepEqual([b[0].usedPct, b[0].forecastPct, b[0].thresholds.length], [75.1, 120, 1]);

  let pages = 0;
  const { aws, calls } = fake({
    "ce get-cost-and-usage": (a) => (pages++ === 0 ? { ResultsByTime: [month("2026-11-01", [["Amazon EC2", 10]])], NextPageToken: "p2" } : { ResultsByTime: [month("2026-11-01", [["Amazon S3", 5]])] }),
    "budgets describe-budgets": { Budgets: [] },
  });
  const r = await run("cost", aws, { service: "Amazon EC2", by: "USAGE_TYPE" });
  assert.deepEqual(r.requests, { costExplorer: 2, usd: 0.02 });
  assert.deepEqual(r.months[0].top.map((x) => x.key), ["Amazon EC2", "Amazon S3"]);
  assert.equal(r.budgetsNote, "no budgets are set in this account");
  const ce = calls.filter((c) => c[0] === "ce");
  assert.equal(ce[1][ce[1].indexOf("--next-page-token") + 1], "p2");
  assert.match(ce[0][ce[0].indexOf("--filter") + 1], /"SERVICE"/);
  assert.match(ce[0].join(" "), /--group-by Type=DIMENSION,Key=USAGE_TYPE/);

  const free = fake({ "budgets describe-budgets": { Budgets: [] } });
  const r2 = await run("cost", free.aws, { spend: false });
  assert.equal(r2.requests.costExplorer, 0);
  assert.equal(free.calls.some((c) => c[0] === "ce"), false, "spend: false makes no Cost Explorer request");
});

const ev = (name, time, { error, who = "Admin", match = "" } = {}) => ({
  EventName: name,
  EventTime: time,
  EventSource: "ec2.amazonaws.com",
  CloudTrailEvent: JSON.stringify({ eventName: name, eventTime: time, awsRegion: "eu-west-1", errorCode: error, requestParameters: { x: match }, userIdentity: { type: "AssumedRole", arn: `arn:aws:sts::${ACCOUNT}:assumed-role/${who}/jo`, sessionContext: { sessionIssuer: { userName: who } } } }),
});

test("who-created finds the create event and keeps changes apart from routine calls", async () => {
  assert.equal(creatorOf([{ event: "CreateTags", time: "2026-11-02" }, { event: "RunInstances", time: "2026-11-03" }]).event, "RunInstances");
  assert.equal(creatorOf([{ event: "RunInstances", time: "2026-11-01", error: "UnauthorizedOperation" }]), null);
  const { aws } = fake({
    "cloudtrail lookup-events": (a, r) => (r === "eu-west-1" && a.includes("AttributeKey=ResourceName,AttributeValue=i-0aaa") ? { Events: [ev("AssumeRole", "2026-11-05T00:00:00Z"), ev("StopInstances", "2026-11-04T00:00:00Z", { who: "Ops" }), ev("RunInstances", "2026-11-01T00:00:00Z")] } : { Events: [] }),
  });
  const r = await run("who-created", aws, { resource: "i-0aaa" });
  assert.equal(r.creator.event, "RunInstances");
  assert.equal(r.creator.role, "Admin");
  assert.deepEqual(r.changes.map((e) => e.event), ["RunInstances", "StopInstances"]);
  assert.equal(r.eventCounts.AssumeRole.count, 1);
  assert.equal(r.checked.regions, 2);

  const none = await run("who-created", aws, { resource: "arn:aws:sagemaker:eu-west-1:123456789012:endpoint/acme-ep" });
  assert.deepEqual(none.checked.lookups, ["ResourceName=arn:aws:sagemaker:eu-west-1:123456789012:endpoint/acme-ep", "ResourceName=acme-ep"]);
  assert.equal(none.creator, null);
  assert.match(none.note, /no CloudTrail event names it in 2 regions/);
  assert.match(none.note, /deep: true/);
  await assert.rejects(run("who-created", aws, {}), /resource is required/);
});

test("who-created with eventName matches the name inside the record and reports a capped scan", async () => {
  const many = Array.from({ length: 2000 }, (_, i) => ev("CreateEndpoint", `2026-11-${String(28 - (i % 20)).padStart(2, "0")}T00:00:00Z`, { match: i === 1999 ? "acme-ep" : "other" }));
  const { aws } = fake({ "cloudtrail lookup-events": (a) => (a.includes("AttributeKey=EventName,AttributeValue=CreateEndpoint") ? { Events: many } : { Events: [] }) }, { settings: { AWS_REGIONS: "eu-west-1" } });
  const r = await run("who-created", aws, { resource: "acme-ep", eventName: "CreateEndpoint" });
  assert.equal(r.creator.event, "CreateEndpoint");
  assert.equal(r.checked.capped[0].lookup, "EventName=CreateEndpoint");
  assert.match(r.checked.capped[0].note, /stopped at 2000 events/);
});

test("who-created reads CloudTrail log files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-kit-aws-logs-"));
  const rec = (name, id) => ({ eventName: name, eventTime: "2025-03-01T00:00:00Z", awsRegion: "eu-west-1", requestParameters: { instanceId: id }, userIdentity: { type: "IAMUser", userName: "ci", arn: `arn:aws:iam::${ACCOUNT}:user/ci` } });
  fs.mkdirSync(path.join(dir, "2025", "03", "01"), { recursive: true });
  fs.writeFileSync(path.join(dir, "2025", "03", "01", "a.json.gz"), zlib.gzipSync(JSON.stringify({ Records: [rec("RunInstances", "i-0old"), rec("RunInstances", "i-0other")] })));
  fs.writeFileSync(path.join(dir, "2025", "03", "01", "broken.json.gz"), "not gzip");
  const r = scanLogFiles(dir, "i-0old");
  assert.equal(r.files, 2);
  assert.deepEqual(r.hits.map((h) => [h.event, h.user]), [["RunInstances", "ci"]]);
});

test("endpoint-usage checks every variant and inference component and names the window", async () => {
  const { aws } = fake(
    {
      "sagemaker describe-endpoint": { EndpointStatus: "InService", CreationTime: "2025-01-01T00:00:00Z", ProductionVariants: [{ VariantName: "AllTraffic" }, { VariantName: "Canary" }] },
      "sagemaker list-inference-components": { InferenceComponents: [{ InferenceComponentName: "acme-ic" }] },
      "cloudwatch list-metrics": (a) => (a.includes("Name=EndpointName,Value=acme-ep") ? { Metrics: [{ Dimensions: [{ Name: "EndpointName", Value: "acme-ep" }, { Name: "VariantName", Value: "Shadow" }] }] } : { Metrics: [] }),
    },
    {
      settings: { AWS_DEFAULT_REGION: "eu-west-1" },
      metrics: (ms) => {
        const d = Object.fromEntries(ms.Metric.Dimensions.map((x) => [x.Name, x.Value]));
        if (ms.Metric.MetricName !== "Invocations") return null;
        if (d.VariantName === "Canary") return { Timestamps: ["2026-11-10T00:00:00Z", "2026-11-20T00:00:00Z"], Values: [20, 11] };
        if (d.InferenceComponentName) return { Timestamps: ["2026-11-20T00:00:00Z"], Values: [31] };
        return null;
      },
    },
  );
  const r = await run("endpoint-usage", aws, { endpoint: "acme-ep", days: 90 });
  assert.equal(r.region, "eu-west-1");
  assert.equal(r.checked.dimensionSets, 4, "AllTraffic, Canary, Shadow (from list-metrics) and the inference component");
  assert.equal(r.invocations, 31, "variant and component views are not added together");
  assert.match(r.verdict, /called 31 times in the last 90 days \(first 2026-11-10, last 2026-11-20\)/);
  assert.equal(r.window.days, 90);

  const gone = fake({ "sagemaker describe-endpoint": fail('An error occurred (ValidationException) when calling the DescribeEndpoint operation: Could not find endpoint "acme-old".') }, { settings: { AWS_DEFAULT_REGION: "eu-west-1" } });
  const g = await run("endpoint-usage", gone.aws, { endpoint: "acme-old" });
  assert.equal(g.status, "not found");
  assert.match(g.verdict, /does not exist now.*no invocations in any of the 1 dimension sets checked over the last 30 days/);
  assert.doesNotMatch(g.verdict, /never/);
});

test("abandoned: signals and verdicts name their metric and window", () => {
  assert.equal(signalFor({ kind: "ec2-instance", state: "stopped" }), null);
  assert.deepEqual(signalFor({ kind: "load-balancer", type: "application", id: "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/web/abc" })[0].dimensions, { LoadBalancer: "app/web/abc" });
  assert.equal(signalFor({ kind: "sagemaker-endpoint", name: "ep", variants: ["A", "B"], components: ["ic"] }).length, 3);
  const q = (metric, total, points, extra = {}) => ({ metric, total, points, max: total, use: "total", ...extra });
  assert.equal(judge({ kind: "nat-gateway" }, [q("BytesOutToDestination", 0, 31)], { days: 30 }).verdict, "idle");
  assert.equal(judge({ kind: "nat-gateway" }, [q("BytesOutToDestination", 0, 0)], { days: 30 }).verdict, "unknown", "an always-reported metric with no points says nothing");
  const ep = judge({ kind: "sagemaker-endpoint" }, [q("Invocations", 0, 0, { sparse: true })], { days: 14 });
  assert.equal(ep.verdict, "idle");
  assert.equal(ep.signal.window, "14 days");
  assert.match(ep.signal.note, /only when there is traffic/);
  assert.equal(judge({ kind: "sagemaker-endpoint" }, [q("Invocations", 0, 0, { sparse: true }), q("Invocations", 3, 1, { sparse: true })], { days: 30 }).verdict, "active");
  const cpu = judge({ kind: "ec2-instance", state: "running" }, [{ metric: "CPUUtilization", max: 1.2, points: 30, total: 10, use: "maxDaily" }, q("NetworkIn", 1e6, 30), q("NetworkOut", 1e6, 30)], { days: 30 });
  assert.equal(cpu.verdict, "idle");
  assert.match(cpu.signal.value, /CPU at most 1.2%, network 2 MB/);
  assert.equal(judge({ kind: "ebs-volume", state: "in-use", attachedTo: "i-1" }, null, { days: 30, instanceStates: { "i-1": "stopped" } }).verdict, "stopped-owner");
  assert.equal(judge({ kind: "eks-cluster", nodegroups: 0, fargateProfiles: 0 }, null, { days: 30 }).verdict, "idle");
  assert.equal(judge({ kind: "eks-cluster", nodegroups: 2, fargateProfiles: 0 }, null, { days: 30 }).verdict, "running-no-signal");
  assert.equal(stoppedAt("User initiated (2026-03-04 10:11:12 GMT)"), "2026-03-04T10:11:12.000Z");
  assert.equal(onDemand({ terms: { OnDemand: { a: { priceDimensions: { b: { unit: "Hrs", pricePerUnit: { USD: "0.0450000000" } } } } } } }), 0.045);
});

test("abandoned: a whole run over a made-up account", async () => {
  const product = (usd, unit = "Hrs", attrs = {}) => JSON.stringify({ product: { attributes: attrs }, terms: { OnDemand: { t: { priceDimensions: { d: { unit, pricePerUnit: { USD: String(usd) } } } } } } });
  const { aws, calls } = fake(
    {
      "ec2 describe-instances": (a, r) => ({ Reservations: r === "eu-west-1" ? [{ Instances: [{ InstanceId: "i-busy", InstanceType: "t3.micro", State: { Name: "running" } }, { InstanceId: "i-off", InstanceType: "m5.large", State: { Name: "stopped" }, StateTransitionReason: "User initiated (2026-01-02 08:00:00 GMT)" }] }] : [] }),
      "ec2 describe-volumes": (a, r) => ({ Volumes: r === "eu-west-1" ? [{ VolumeId: "vol-free", State: "available", Size: 100, VolumeType: "gp3", Tags: [{ Key: "Owner", Value: "data-team" }] }, { VolumeId: "vol-off", State: "in-use", Size: 50, VolumeType: "gp3", Attachments: [{ InstanceId: "i-off" }] }] : [] }),
      "ec2 describe-nat-gateways": (a, r) => ({ NatGateways: r === "us-east-1" ? [{ NatGatewayId: "nat-1", State: "available" }] : [] }),
      "ec2 describe-addresses": (a, r) => ({ Addresses: r === "eu-west-1" ? [{ AllocationId: "eipalloc-1", PublicIp: "203.0.113.7" }] : [] }),
      "sagemaker list-endpoints": (a, r) => ({ Endpoints: r === "eu-west-1" ? [{ EndpointName: "acme-ep", EndpointArn: "arn:aws:sagemaker:eu-west-1:123456789012:endpoint/acme-ep", EndpointStatus: "InService" }] : [] }),
      "sagemaker describe-endpoint": { EndpointConfigName: "acme-cfg", ProductionVariants: [{ VariantName: "AllTraffic", CurrentInstanceCount: 2 }] },
      "sagemaker describe-endpoint-config": { ProductionVariants: [{ VariantName: "AllTraffic", InstanceType: "ml.g5.xlarge", InitialInstanceCount: 1 }] },
      "sagemaker list-inference-components": { InferenceComponents: [] },
      "pricing get-products": (a) => {
        const f = a.join(" ");
        if (/instanceType,Value=t3.micro/.test(f)) return { PriceList: [product(0.0104)] };
        if (/volumeApiName,Value=gp3/.test(f)) return { PriceList: [product(0.08, "GB-Mo")] };
        if (/productFamily,Value=NAT Gateway/.test(f)) return { PriceList: [product(0.045, "GB", { usagetype: "NatGateway-Bytes" }), product(0.045, "Hrs", { usagetype: "USE1-NatGateway-Hours" })] };
        if (/instanceName,Value=ml.g5.xlarge/.test(f)) return { PriceList: [product(1.41)] };
        return { PriceList: [] };
      },
      "cloudtrail lookup-events": (a) => (a.includes("AttributeKey=ResourceName,AttributeValue=arn:aws:sagemaker:eu-west-1:123456789012:endpoint/acme-ep") ? { Events: [ev("CreateEndpoint", "2026-10-01T00:00:00Z")] } : { Events: [] }),
    },
    {
      metrics: (ms) => {
        const m = ms.Metric.MetricName;
        if (m === "CPUUtilization") return { Timestamps: ["2026-11-20T00:00:00Z"], Values: [40] };
        if (m === "BytesOutToDestination") return { Timestamps: ["2026-11-20T00:00:00Z", "2026-11-21T00:00:00Z"], Values: [0, 0] };
        return null; // Invocations: none
      },
    },
  );
  const r = await run("abandoned", aws, { days: 30, creators: 5 });
  const by = Object.fromEntries(r.candidates.map((c) => [c.id, c]));
  assert.deepEqual(Object.keys(by).sort(), ["acme-ep", "eipalloc-1", "nat-1", "vol-free", "vol-off"]);
  assert.equal(by["acme-ep"].verdict, "idle");
  assert.equal(by["acme-ep"].monthly, 2058.6, "2 x ml.g5.xlarge at 1.41 for 730 hours");
  assert.match(by["acme-ep"].signal.note, /only when there is traffic/);
  assert.equal(by["acme-ep"].creator.event, "CreateEndpoint");
  assert.deepEqual([by["nat-1"].verdict, by["nat-1"].monthly], ["idle", 32.85]);
  assert.deepEqual([by["vol-free"].verdict, by["vol-free"].monthly, by["vol-free"].ownerTags], ["unattached", 8, { Owner: "data-team" }]);
  assert.equal(by["vol-off"].verdict, "stopped-owner");
  assert.deepEqual([by["eipalloc-1"].verdict, by["eipalloc-1"].monthly], ["unassociated", 3.65]);
  assert.equal(r.candidates[0].id, "acme-ep", "sorted by monthly cost");
  assert.equal(r.summary.byVerdict.active, 1, "the busy instance is active");
  assert.ok(!by["i-off"], "a stopped instance costs nothing for compute, so it is not listed");
  assert.equal(calls.filter((c) => c[0] === "ce").length, 0, "no Cost Explorer request");
  assert.equal(calls.some((c) => /^(delete|stop|terminate|modify)/.test(c[1] ?? "")), false, "reads only");
});

test("inventory returns what finished by its deadline, lists the rest as pending, and a second run reuses the calls", async () => {
  let slowCalls = 0;
  const executor = async (args) => {
    if (args[0] === "sts") return ok({ Account: ACCOUNT, Arn: "arn" });
    if (args[1] === "describe-nat-gateways") {
      slowCalls++;
      await new Promise((r) => setTimeout(r, 300));
      return ok({ NatGateways: [{ NatGatewayId: "nat-slow", State: "available" }] });
    }
    if (args[1] === "describe-addresses") return ok({ Addresses: [{ AllocationId: "eipalloc-1" }] });
    return ok({});
  };
  const aws = makeAws({ settings: { AWS_REGIONS: "eu-west-1" }, executor, env: { PATH: "/usr/bin", ASK_KIT_AWS_STATE: STATE }, home: STATE });
  const first = await run("inventory", aws, { kinds: "elastic-ip,nat-gateway", wait: 0.1 });
  assert.deepEqual(first.counts, { "elastic-ip": 1 });
  assert.deepEqual(first.pending, { "nat-gateway": ["eu-west-1"] });
  assert.match(first.note, /Run the same script again/);
  const second = await run("inventory", aws, { kinds: "elastic-ip,nat-gateway" });
  assert.deepEqual(second.counts, { "elastic-ip": 1, "nat-gateway": 1 });
  assert.equal(second.pending, undefined);
  assert.equal(slowCalls, 1, "the second run awaited the first run's call");
  await run("inventory", aws, { kinds: "nat-gateway", fresh: true });
  assert.equal(slowCalls, 2, "fresh lists again");
});
