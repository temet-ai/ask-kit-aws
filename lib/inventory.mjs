// What an account holds, per region: one collector per kind of resource, each one or two CLI calls,
// reduced to rows {kind, region, id, name, state, type, created, ...}. Used by the inventory and
// abandoned scripts.

const tagsOf = (list) => Object.fromEntries((list ?? []).map((t) => [t.Key ?? t.key, t.Value ?? t.value]));
const nameTag = (list) => tagsOf(list).Name ?? null;
const chunks = (xs, n) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

// "User initiated (2026-03-04 10:11:12 GMT)" -> ISO time
export const stoppedAt = (reason) => {
  const m = String(reason ?? "").match(/\((\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) GMT\)/);
  return m ? new Date(m[1].replace(" ", "T") + "Z").toISOString() : null;
};

/** Collectors by kind. `call` is the aws arguments; `rows` maps the JSON; `more` adds detail with further calls. */
export const COLLECTORS = {
  "ec2-instance": {
    call: ["ec2", "describe-instances", "--filters", "Name=instance-state-name,Values=pending,running,stopping,stopped"],
    rows: (j) =>
      (j.Reservations ?? []).flatMap((r) => r.Instances ?? []).map((i) => ({
        id: i.InstanceId,
        name: nameTag(i.Tags),
        state: i.State?.Name,
        type: i.InstanceType,
        created: i.LaunchTime,
        ...(i.State?.Name === "stopped" ? { stoppedAt: stoppedAt(i.StateTransitionReason) } : {}),
        volumes: (i.BlockDeviceMappings ?? []).map((b) => b.Ebs?.VolumeId).filter(Boolean),
        tags: tagsOf(i.Tags),
      })),
  },
  "ebs-volume": {
    call: ["ec2", "describe-volumes"],
    rows: (j) =>
      (j.Volumes ?? []).map((v) => ({
        id: v.VolumeId,
        name: nameTag(v.Tags),
        state: v.State === "available" ? "unattached" : v.State,
        type: v.VolumeType,
        sizeGiB: v.Size,
        created: v.CreateTime,
        attachedTo: v.Attachments?.[0]?.InstanceId ?? null,
        tags: tagsOf(v.Tags),
      })),
  },
  "ebs-snapshot": {
    call: ["ec2", "describe-snapshots", "--owner-ids", "self"],
    rows: (j) => (j.Snapshots ?? []).map((s) => ({ id: s.SnapshotId, name: nameTag(s.Tags), state: s.State, sizeGiB: s.VolumeSize, created: s.StartTime, volume: s.VolumeId, description: s.Description ? String(s.Description).slice(0, 80) : null, tags: tagsOf(s.Tags) })),
  },
  "elastic-ip": {
    call: ["ec2", "describe-addresses"],
    rows: (j) => (j.Addresses ?? []).map((a) => ({ id: a.AllocationId ?? a.PublicIp, name: nameTag(a.Tags) ?? a.PublicIp, state: a.AssociationId ? "associated" : "unassociated", attachedTo: a.InstanceId ?? a.NetworkInterfaceId ?? null, tags: tagsOf(a.Tags) })),
  },
  "nat-gateway": {
    call: ["ec2", "describe-nat-gateways", "--filter", "Name=state,Values=pending,available"],
    rows: (j) => (j.NatGateways ?? []).map((n) => ({ id: n.NatGatewayId, name: nameTag(n.Tags), state: n.State, vpc: n.VpcId, created: n.CreateTime, tags: tagsOf(n.Tags) })),
  },
  vpc: {
    call: ["ec2", "describe-vpcs"],
    rows: (j) => (j.Vpcs ?? []).map((v) => ({ id: v.VpcId, name: nameTag(v.Tags), state: v.IsDefault ? "default" : v.State, cidr: v.CidrBlock, isDefault: !!v.IsDefault, tags: tagsOf(v.Tags) })),
  },
  "load-balancer": {
    call: ["elbv2", "describe-load-balancers"],
    rows: (j) => (j.LoadBalancers ?? []).map((l) => ({ id: l.LoadBalancerArn, name: l.LoadBalancerName, state: l.State?.Code, type: l.Type, created: l.CreatedTime, vpc: l.VpcId })),
  },
  "classic-load-balancer": {
    call: ["elb", "describe-load-balancers"],
    rows: (j) => (j.LoadBalancerDescriptions ?? []).map((l) => ({ id: l.LoadBalancerName, name: l.LoadBalancerName, state: `${(l.Instances ?? []).length} instances`, type: "classic", created: l.CreatedTime, vpc: l.VPCId })),
  },
  "eks-cluster": {
    call: ["eks", "list-clusters"],
    rows: (j) => (j.clusters ?? []).map((n) => ({ id: n, name: n })),
    more: async (aws, region, rows) => {
      for (const r of rows) {
        const [c, ng, fp] = await Promise.all([
          aws.json("eks", "describe-cluster", "--name", r.name, "--region", region).catch(() => null),
          aws.json("eks", "list-nodegroups", "--cluster-name", r.name, "--region", region).catch(() => null),
          aws.json("eks", "list-fargate-profiles", "--cluster-name", r.name, "--region", region).catch(() => null),
        ]);
        Object.assign(r, { state: c?.cluster?.status ?? null, version: c?.cluster?.version ?? null, created: c?.cluster?.createdAt ?? null, nodegroups: ng?.nodegroups?.length ?? null, fargateProfiles: fp?.fargateProfileNames?.length ?? null, tags: c?.cluster?.tags ?? {} });
      }
    },
  },
  "ecs-cluster": {
    call: ["ecs", "list-clusters"],
    rows: (j) => (j.clusterArns ?? []).map((a) => ({ id: a, name: a.split("/").at(-1) })),
    more: async (aws, region, rows) => {
      for (const part of chunks(rows, 100)) {
        const d = await aws.json("ecs", "describe-clusters", "--clusters", ...part.map((r) => r.id), "--region", region).catch(() => null);
        for (const c of d?.clusters ?? []) {
          const r = part.find((x) => x.id === c.clusterArn);
          if (r) Object.assign(r, { state: c.status, runningTasks: c.runningTasksCount, services: c.activeServicesCount, containerInstances: c.registeredContainerInstancesCount });
        }
      }
    },
  },
  "rds-instance": {
    call: ["rds", "describe-db-instances"],
    rows: (j) => (j.DBInstances ?? []).map((d) => ({ id: d.DBInstanceIdentifier, name: d.DBInstanceIdentifier, arn: d.DBInstanceArn, state: d.DBInstanceStatus, type: d.DBInstanceClass, engine: d.Engine, multiAZ: !!d.MultiAZ, storageGiB: d.AllocatedStorage, created: d.InstanceCreateTime, cluster: d.DBClusterIdentifier ?? null, tags: tagsOf(d.TagList) })),
  },
  "rds-cluster": {
    call: ["rds", "describe-db-clusters"],
    rows: (j) => (j.DBClusters ?? []).map((d) => ({ id: d.DBClusterIdentifier, name: d.DBClusterIdentifier, state: d.Status, engine: d.Engine, type: d.EngineMode ?? null, created: d.ClusterCreateTime, members: (d.DBClusterMembers ?? []).length, tags: tagsOf(d.TagList) })),
  },
  "sagemaker-endpoint": {
    call: ["sagemaker", "list-endpoints"],
    rows: (j) => (j.Endpoints ?? []).map((e) => ({ id: e.EndpointName, name: e.EndpointName, arn: e.EndpointArn, state: e.EndpointStatus, created: e.CreationTime, modified: e.LastModifiedTime })),
  },
  "sagemaker-inference-component": {
    call: ["sagemaker", "list-inference-components"],
    rows: (j) => (j.InferenceComponents ?? []).map((c) => ({ id: c.InferenceComponentName, name: c.InferenceComponentName, arn: c.InferenceComponentArn, state: c.InferenceComponentStatus, endpoint: c.EndpointName, created: c.CreationTime })),
  },
  "sagemaker-notebook": {
    call: ["sagemaker", "list-notebook-instances"],
    rows: (j) => (j.NotebookInstances ?? []).map((n) => ({ id: n.NotebookInstanceName, name: n.NotebookInstanceName, arn: n.NotebookInstanceArn, state: n.NotebookInstanceStatus, type: n.InstanceType, created: n.CreationTime, modified: n.LastModifiedTime })),
  },
  "sagemaker-domain": {
    call: ["sagemaker", "list-domains"],
    rows: (j) => (j.Domains ?? []).map((d) => ({ id: d.DomainId, name: d.DomainName, state: d.Status, created: d.CreationTime })),
  },
  "sagemaker-app": {
    call: ["sagemaker", "list-apps"],
    // describe-app gives the instance type and the last user activity: done for running apps only, by the abandoned script.
    rows: (j) => (j.Apps ?? []).filter((a) => a.Status !== "Deleted").map((a) => ({ id: `${a.DomainId}/${a.UserProfileName ?? a.SpaceName ?? "-"}/${a.AppType}/${a.AppName}`, name: a.AppName, state: a.Status, type: a.AppType, domain: a.DomainId, owner: a.UserProfileName ?? a.SpaceName ?? null, ownerIsSpace: !a.UserProfileName && !!a.SpaceName, created: a.CreationTime })),
  },
  "sagemaker-training-job": {
    call: ["sagemaker", "list-training-jobs", "--status-equals", "InProgress"],
    rows: (j) => (j.TrainingJobSummaries ?? []).map((t) => ({ id: t.TrainingJobName, name: t.TrainingJobName, state: t.TrainingJobStatus, created: t.CreationTime })),
  },
  "opensearch-domain": {
    call: ["opensearch", "list-domain-names"],
    rows: (j) => (j.DomainNames ?? []).map((d) => ({ id: d.DomainName, name: d.DomainName, engine: d.EngineType ?? null })),
    more: async (aws, region, rows) => {
      for (const part of chunks(rows, 5)) {
        const d = await aws.json("opensearch", "describe-domains", "--domain-names", ...part.map((r) => r.name), "--region", region).catch(() => null);
        for (const s of d?.DomainStatusList ?? []) {
          const r = part.find((x) => x.name === s.DomainName);
          const c = s.ClusterConfig ?? {};
          if (r) Object.assign(r, { id: s.ARN ?? r.id, state: s.Processing ? "processing" : s.Deleted ? "deleted" : "active", type: c.InstanceType, instances: c.InstanceCount, dedicatedMaster: c.DedicatedMasterEnabled ? { type: c.DedicatedMasterType, count: c.DedicatedMasterCount } : null, storageGiB: s.EBSOptions?.VolumeSize ? s.EBSOptions.VolumeSize * (c.InstanceCount ?? 1) : null, version: s.EngineVersion });
        }
      }
    },
  },
  "opensearch-serverless-collection": {
    call: ["opensearchserverless", "list-collections"],
    rows: (j) => (j.collectionSummaries ?? []).map((c) => ({ id: c.id, name: c.name, state: c.status, arn: c.arn })),
  },
  "cloudformation-stack": {
    call: ["cloudformation", "list-stacks", "--stack-status-filter", "CREATE_IN_PROGRESS", "CREATE_COMPLETE", "ROLLBACK_COMPLETE", "ROLLBACK_FAILED", "CREATE_FAILED", "DELETE_FAILED", "UPDATE_COMPLETE", "UPDATE_IN_PROGRESS", "UPDATE_ROLLBACK_COMPLETE", "UPDATE_ROLLBACK_FAILED", "IMPORT_COMPLETE", "IMPORT_ROLLBACK_COMPLETE"],
    rows: (j) => (j.StackSummaries ?? []).filter((s) => !s.ParentId).map((s) => ({ id: s.StackName, name: s.StackName, state: s.StackStatus, created: s.CreationTime, modified: s.LastUpdatedTime ?? null })),
  },
  "lambda-function": {
    call: ["lambda", "list-functions"],
    rows: (j) => (j.Functions ?? []).map((f) => ({ id: f.FunctionName, name: f.FunctionName, type: f.Runtime ?? f.PackageType, modified: f.LastModified, memoryMB: f.MemorySize })),
  },
  "bedrock-provisioned-throughput": {
    call: ["bedrock", "list-provisioned-model-throughputs"],
    rows: (j) => (j.provisionedModelSummaries ?? []).map((p) => ({ id: p.provisionedModelArn, name: p.provisionedModelName, state: p.status, type: String(p.modelArn ?? "").split("/").at(-1), units: p.modelUnits, created: p.creationTime })),
  },
};

/** Kinds that are not per region: listed once. */
export const GLOBAL_COLLECTORS = {
  "s3-bucket": {
    call: ["s3api", "list-buckets"],
    rows: (j) => (j.Buckets ?? []).map((b) => ({ id: b.Name, name: b.Name, region: b.BucketRegion ?? null, created: b.CreationDate })),
  },
};

export const ALL_KINDS = [...Object.keys(COLLECTORS), ...Object.keys(GLOBAL_COLLECTORS)];

const unavailable = (msg) => /Could not connect to the endpoint URL|UnrecognizedClientException|not supported in this region|is not available in|SubscriptionRequired|OptInRequired|UnknownOperation|Invalid choice/i.test(msg);

/**
 * Collect the given kinds in the given regions. Each kind-and-region call is memoised for the session (10 minutes), so a
 * second run returns at once what the first finished. waitMs: return after this long with what has finished, and list the
 * rest under `pending` (it keeps loading). Returns {rows, errors, unavailable, pending}.
 */
export async function collect(aws, { kinds = ALL_KINDS, regions, waitMs = null, fresh = false } = {}) {
  const rs = regions ?? (await aws.regions());
  const want = kinds.filter((k) => COLLECTORS[k]);
  const one = (kind, c, region) =>
    aws.memo(`collect|${kind}|${region ?? "global"}${fresh ? `|${Date.now()}` : ""}`, async () => {
      try {
        const j = await aws.json(...c.call, ...(region ? ["--region", region] : []), { timeoutMs: 90_000 });
        const got = c.rows(j ?? {}).map((r) => ({ kind, region: r.region ?? region, ...r }));
        if (c.more && got.length) await c.more(aws, region, got);
        return { rows: got };
      } catch (e) {
        const msg = String(e.message ?? e);
        return unavailable(msg) ? { unavailable: true } : { error: { kind, region, error: msg.slice(0, 240), ...(e.hint ? { hint: e.hint } : {}) } };
      }
    });
  const jobs = [
    ...rs.flatMap((region) => want.map((k) => ({ kind: k, region, p: one(k, COLLECTORS[k], region) }))),
    ...kinds.filter((k) => GLOBAL_COLLECTORS[k]).map((k) => ({ kind: k, region: null, p: one(k, GLOBAL_COLLECTORS[k], null) })),
  ];
  for (const j of jobs) j.p.then((v) => (j.v = v));
  const all = Promise.all(jobs.map((j) => j.p));
  if (waitMs) await Promise.race([all, new Promise((r) => setTimeout(r, waitMs).unref?.())]);
  else await all;
  await new Promise((r) => setImmediate(r));
  const rows = [];
  const errors = [];
  const notThere = {};
  const pending = {};
  for (const j of jobs) {
    if (!j.v) (pending[j.kind] ??= []).push(j.region ?? "global");
    else if (j.v.rows) rows.push(...j.v.rows.map((r) => ({ ...r })));
    else if (j.v.unavailable) (notThere[j.kind] ??= []).push(j.region);
    else if (j.v.error) errors.push(j.v.error);
  }
  for (const k of Object.keys(notThere)) notThere[k].sort();
  return { regions: rs, rows, errors, unavailable: notThere, pending };
}

/** Counts by kind, and by region then kind (non-zero only). */
export function counts(rows) {
  const byKind = {};
  const byRegion = {};
  for (const r of rows) {
    byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    const reg = r.region ?? "global";
    (byRegion[reg] ??= {})[r.kind] = (byRegion[reg][r.kind] ?? 0) + 1;
  }
  return { byKind, byRegion };
}

export const kindList = (v) => (v == null ? null : (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).filter(Boolean));
