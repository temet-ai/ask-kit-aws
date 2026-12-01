import { collect, counts, kindList, ALL_KINDS } from "../lib/inventory.mjs";

export const meta = {
  purpose:
    "What is in this account, in every enabled region at once (or the regions given): EC2 instances, EBS volumes and snapshots, Elastic IPs, NAT gateways, non-default VPCs, load balancers, EKS and ECS clusters, RDS instances and clusters, SageMaker endpoints, inference components, notebooks, domains, apps and running training jobs, OpenSearch domains and serverless collections, CloudFormation stacks, Lambda functions, Bedrock provisioned throughput, and S3 buckets. Counts by kind and by region, then rows.",
  params: {
    regions: "comma-separated regions, optional (default: AWS_REGIONS or the account's enabled regions)",
    kinds: `comma-separated kinds, optional (default all): ${ALL_KINDS.join(", ")}`,
    max: "rows to return, optional (default 300; counts always cover everything)",
  },
  returns: "{account, regions, counts:{<kind>: n}, byRegion:{<region>:{<kind>: n}}, defaultVpcs, rows:[{kind, region, id, name, state, type, created, ...}], truncated, unavailable:{<kind>:[region]}, errors:[{kind, region, error, hint}]}",
  example: 'await scripts.run("inventory", { kinds: "ec2-instance,nat-gateway,sagemaker-endpoint" })',
};

export default async function ({ aws }, { regions, kinds, max = 300 } = {}) {
  const want = kindList(kinds) ?? ALL_KINDS;
  const bad = want.filter((k) => !ALL_KINDS.includes(k));
  if (bad.length) throw new Error(`unknown kinds: ${bad.join(", ")}; known: ${ALL_KINDS.join(", ")}`);
  const [who, got] = await Promise.all([aws.account().catch((e) => ({ error: e.message })), collect(aws, { kinds: want, regions: kindList(regions) ?? undefined })]);
  if (who.error && got.errors.length && got.rows.length === 0) throw new Error(who.error);
  const defaultVpcs = got.rows.filter((r) => r.kind === "vpc" && r.isDefault).length;
  const rows = got.rows.filter((r) => !(r.kind === "vpc" && r.isDefault));
  rows.sort((a, b) => a.kind.localeCompare(b.kind) || String(a.region).localeCompare(String(b.region)) || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  const { byKind, byRegion } = counts(rows);
  const slim = rows.slice(0, max).map(({ tags, ...r }) => ({ ...r, ...(tags && Object.keys(tags).length ? { tags: Object.fromEntries(Object.entries(tags).slice(0, 8)) } : {}) }));
  return {
    account: who.account ?? null,
    regions: got.regions,
    checked: want,
    counts: byKind,
    byRegion,
    defaultVpcs,
    rows: slim,
    truncated: Math.max(0, rows.length - max),
    unavailable: got.unavailable,
    errors: got.errors.slice(0, 40),
  };
}
