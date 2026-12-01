// What a resource costs each month at on-demand list price: the AWS Price List API (free, served
// from us-east-1) for anything priced by instance type, volume type or region, and a few fixed
// list prices where that API is awkward. Every figure says where it came from. It is an estimate
// of the running charge, not the bill: Cost Explorer is the bill.

export const HOURS_PER_MONTH = 730;

// Fixed on-demand list prices (USD, us-east-1). Other regions differ by a few per cent; every result that uses one says so.
export const FIXED = {
  "elastic-ip": { hourly: 0.005, what: "public IPv4 address, per hour" },
  "eks-cluster": { hourly: 0.1, what: "EKS control plane, standard support, per hour" },
  "load-balancer:application": { hourly: 0.0225, what: "ALB per hour, before LCUs" },
  "load-balancer:network": { hourly: 0.0225, what: "NLB per hour, before NLCUs" },
  "load-balancer:gateway": { hourly: 0.0125, what: "GWLB per hour, before GLCUs" },
  "classic-load-balancer": { hourly: 0.025, what: "Classic LB per hour, before data" },
  "opensearch-serverless-collection": { hourly: 0.48, what: "at least 1 indexing OCU and 1 search OCU at 0.24 per OCU-hour; collections in one account share OCUs" },
  "ebs-snapshot": { perGiBMonth: 0.05, what: "standard snapshot storage per GiB-month, of the volume size (an upper bound: snapshots are incremental)" },
};

const RDS_ENGINE = (e) => {
  const x = String(e ?? "").toLowerCase();
  if (x === "postgres") return "PostgreSQL";
  if (x === "mysql") return "MySQL";
  if (x === "mariadb") return "MariaDB";
  if (x === "aurora-postgresql") return "Aurora PostgreSQL";
  if (x === "aurora-mysql" || x === "aurora") return "Aurora MySQL";
  if (x.startsWith("sqlserver")) return "SQL Server";
  if (x.startsWith("oracle")) return "Oracle";
  if (x.startsWith("db2")) return "Db2";
  return null;
};

/** The on-demand price per unit from a Price List product, for the given unit ("Hrs", "GB-Mo"). */
export function onDemand(product, unit = "Hrs") {
  const p = typeof product === "string" ? JSON.parse(product) : product;
  for (const term of Object.values(p?.terms?.OnDemand ?? {})) {
    for (const d of Object.values(term.priceDimensions ?? {})) {
      const usd = Number(d.pricePerUnit?.USD);
      if (d.unit === unit && usd > 0) return usd;
    }
  }
  return null;
}

export function makePricing(aws) {
  const cache = new Map();
  const products = (service, filters) => {
    const key = service + JSON.stringify(filters);
    if (!cache.has(key)) {
      cache.set(
        key,
        aws
          .json("pricing", "get-products", "--region", "us-east-1", "--service-code", service, "--filters", ...Object.entries(filters).map(([k, v]) => `Type=TERM_MATCH,Field=${k},Value=${v}`), "--max-items", "40")
          .then((r) => (r?.PriceList ?? []).map((x) => (typeof x === "string" ? JSON.parse(x) : x)))
          .catch(() => []),
      );
    }
    return cache.get(key);
  };
  const first = async (service, filters, unit = "Hrs", pick = () => true) => {
    for (const p of await products(service, filters)) {
      if (!pick(p)) continue;
      const v = onDemand(p, unit);
      if (v != null) return v;
    }
    return null;
  };

  /** {monthly, hourly?, source, basis} for a row from lib/inventory, or {monthly: null, why}. Only what runs is charged here. */
  return async function price(row) {
    const region = row.region;
    const api = (hourly, basis, n = 1) => (hourly == null ? { monthly: null, why: `no list price found for ${basis}` } : { monthly: round(hourly * HOURS_PER_MONTH * n), hourly: round(hourly * n, 4), source: "price-list-api", basis });
    const fixed = (k, n = 1) => ({ monthly: round(FIXED[k].hourly * HOURS_PER_MONTH * n), hourly: FIXED[k].hourly * n, source: "list-price-us-east-1", basis: FIXED[k].what });
    switch (row.kind) {
      case "ec2-instance": {
        if (row.state !== "running") return { monthly: 0, source: "stopped", basis: "a stopped instance is not charged for compute; its volumes are" };
        return api(await first("AmazonEC2", { regionCode: region, instanceType: row.type, operatingSystem: "Linux", tenancy: "Shared", preInstalledSw: "NA", capacitystatus: "Used" }), `${row.type} Linux on-demand in ${region}`);
      }
      case "ebs-volume": {
        const gb = await first("AmazonEC2", { regionCode: region, productFamily: "Storage", volumeApiName: row.type }, "GB-Mo");
        return gb == null ? { monthly: null, why: `no list price for ${row.type}` } : { monthly: round(gb * row.sizeGiB), source: "price-list-api", basis: `${row.sizeGiB} GiB ${row.type} at ${gb}/GiB-month in ${region} (IOPS and throughput above the baseline are extra)` };
      }
      case "nat-gateway":
        return api(await first("AmazonEC2", { regionCode: region, productFamily: "NAT Gateway" }, "Hrs", (p) => /NatGateway-Hours$/.test(p.product?.attributes?.usagetype ?? "")), `NAT gateway hours in ${region}, before data processed`);
      case "elastic-ip":
        return fixed("elastic-ip");
      case "eks-cluster":
        return { ...fixed("eks-cluster"), basis: `${FIXED["eks-cluster"].what}; nodes are counted as EC2 instances` };
      case "load-balancer":
        return FIXED[`load-balancer:${row.type}`] ? fixed(`load-balancer:${row.type}`) : { monthly: null, why: `no list price for a ${row.type} load balancer` };
      case "classic-load-balancer":
        return fixed("classic-load-balancer");
      case "opensearch-serverless-collection":
        return fixed("opensearch-serverless-collection");
      case "ebs-snapshot":
        return { monthly: round(FIXED["ebs-snapshot"].perGiBMonth * (row.sizeGiB ?? 0)), source: "list-price-us-east-1", basis: FIXED["ebs-snapshot"].what };
      case "rds-instance": {
        if (row.state === "stopped") return { monthly: 0, source: "stopped", basis: "a stopped database is not charged for the instance (it restarts by itself after 7 days); storage still is" };
        const engine = RDS_ENGINE(row.engine);
        const filters = { regionCode: region, instanceType: row.type, ...(engine ? { databaseEngine: engine } : {}) };
        if (!/^aurora/.test(row.engine ?? "")) filters.deploymentOption = row.multiAZ ? "Multi-AZ" : "Single-AZ";
        return api(await first("AmazonRDS", filters), `${row.type} ${engine ?? row.engine} ${filters.deploymentOption ?? ""} in ${region}, before storage`.replace(/\s+/g, " "));
      }
      case "sagemaker-notebook": {
        if (row.state !== "InService") return { monthly: 0, source: "stopped", basis: `notebook is ${row.state}` };
        const h = (await first("AmazonSageMaker", { regionCode: region, instanceName: row.type, component: "Notebook" })) ?? (await first("AmazonSageMaker", { regionCode: region, instanceName: row.type, component: "Hosting" }));
        return api(h, `${row.type} notebook in ${region}`);
      }
      case "sagemaker-endpoint": {
        if (!row.instances?.length) return { monthly: null, why: "no instance type known (serverless endpoints are charged per request)" };
        let total = 0;
        const parts = [];
        for (const v of row.instances) {
          const h = await first("AmazonSageMaker", { regionCode: region, instanceName: v.type, component: "Hosting" });
          if (h == null) return { monthly: null, why: `no list price for ${v.type} hosting in ${region}` };
          total += h * v.count;
          parts.push(`${v.count} x ${v.type}`);
        }
        return { monthly: round(total * HOURS_PER_MONTH), hourly: round(total, 4), source: "price-list-api", basis: `${parts.join(" + ")} hosting in ${region}` };
      }
      case "opensearch-domain": {
        if (!row.type) return { monthly: null, why: "instance type unknown" };
        const h = await first("AmazonES", { regionCode: region, instanceType: row.type });
        if (h == null) return { monthly: null, why: `no list price for ${row.type}` };
        let total = h * (row.instances ?? 1);
        let basis = `${row.instances ?? 1} x ${row.type}`;
        if (row.dedicatedMaster?.type) {
          const m = await first("AmazonES", { regionCode: region, instanceType: row.dedicatedMaster.type });
          if (m != null) {
            total += m * (row.dedicatedMaster.count ?? 0);
            basis += ` + ${row.dedicatedMaster.count} x ${row.dedicatedMaster.type} masters`;
          }
        }
        return { monthly: round(total * HOURS_PER_MONTH), hourly: round(total, 4), source: "price-list-api", basis: `${basis} in ${region}, before storage` };
      }
      default:
        return { monthly: null, why: `no price model for ${row.kind}` };
    }
  };
}

export const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
