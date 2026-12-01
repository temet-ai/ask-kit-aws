import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { parseTrailEvent } from "../aws.mjs";

export const meta = {
  purpose:
    "Who created a resource and when, and who else touched it, from CloudTrail: lookup-events by resource name (an id, a name or an ARN; an ARN is also tried by its last part) in every enabled region or the ones given, over the last 90 days at most. With eventSource (e.g. sagemaker.amazonaws.com) it also scans that service's events for the name, for resources CloudTrail does not index by name. With deep: true and a from/to window, it reads the trail's own log files from S3 (copied into the kit's state folder) for anything older than 90 days.",
  params: {
    resource: "the resource id, name or ARN (required)",
    region: "one region or a comma-separated list, optional (default: all enabled)",
    days: "how far back lookup-events looks, at most 90 (default 90)",
    eventSource: "a service's event source to scan for the name, optional (sagemaker.amazonaws.com, ec2.amazonaws.com, ...); scans the newest 3000 events, which may cover less than 90 days",
    eventName: "event names to look up and match the name in, comma-separated, optional (CreateEndpoint,DeleteEndpoint): narrower and reaches further back than eventSource",
    deep: "true to read the trail's log files in S3 for from..to",
    from: "deep: first day YYYY-MM-DD",
    to: "deep: last day YYYY-MM-DD (default from; at most 31 days)",
  },
  returns:
    "{resource, creator:{time, event, user, arn, role, via, region}|null, changes:[{time, event, user, arn, region, error}] (not reads or AssumeRole), eventCounts:{<event>:{count, first, last, by}}, total, checked:{regions, window, lookups, capped?:[{region, lookup, scanned, reachedBackTo}], deep?}, note?}",
  example: 'await scripts.run("who-created", { resource: "i-0123456789abcdef0", region: "eu-west-1" })',
};

const CREATE = /^(Create|Run|Put|Register|Allocate|Launch|Import|Copy|Request|Start|Add|Deploy)[A-Z]/;

export function creatorOf(events) {
  const ok = events.filter((e) => !e.error && CREATE.test(e.event ?? "") && !/Tag/.test(e.event)).sort((a, b) => (String(a.time) < String(b.time) ? -1 : 1));
  return ok.find((e) => /^(Create|Run|Allocate|Launch|Register|Import|Copy|Request)/.test(e.event)) ?? ok[0] ?? null;
}

const days = (from, to) => {
  const out = [];
  const a = new Date(from + "T00:00:00Z");
  const b = new Date((to ?? from) + "T00:00:00Z");
  for (let d = a; d <= b && out.length < 31; d = new Date(d.getTime() + 86400_000)) out.push(d.toISOString().slice(0, 10));
  return out;
};

/** Read CloudTrail log files (.json.gz) under dir and keep records that mention text. */
export function scanLogFiles(dir, text) {
  const hits = [];
  let files = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.json(\.gz)?$/.test(e.name)) {
        files++;
        try {
          const buf = fs.readFileSync(p);
          const j = JSON.parse((e.name.endsWith(".gz") ? zlib.gunzipSync(buf) : buf).toString("utf8"));
          for (const r of j.Records ?? []) if (JSON.stringify(r).includes(text)) hits.push(parseTrailEvent(r));
        } catch {}
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return { files, hits };
}

async function deepSearch(aws, { resource, from, to, regions }) {
  const { account } = await aws.account();
  const trails = (await aws.json("cloudtrail", "describe-trails", "--include-shadow-trails")).trailList?.filter((t) => t.S3BucketName) ?? [];
  if (!trails.length) return { note: "no trail delivers log files to S3, so nothing older than 90 days is kept" };
  const seen = new Set();
  const report = [];
  const hits = [];
  let files = 0;
  for (const t of trails) {
    const key = `${t.S3BucketName}/${t.S3KeyPrefix ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const status = await aws.json("cloudtrail", "get-trail-status", "--name", t.TrailARN ?? t.Name, ...(t.HomeRegion ? ["--region", t.HomeRegion] : [])).catch(() => null);
    const delivered = status?.LatestDeliveryTime ?? null;
    const stale = status && !status.IsLogging ? `the trail is not logging; its last delivery was ${String(delivered ?? "never").slice(0, 10)}, so there are no log files after that` : null;
    const base = `${t.S3KeyPrefix ? t.S3KeyPrefix.replace(/\/$/, "") + "/" : ""}AWSLogs/`;
    const list = async (prefix) => (await aws.json("s3api", "list-objects-v2", "--bucket", t.S3BucketName, "--prefix", prefix, "--delimiter", "/", "--max-items", "1000"))?.CommonPrefixes?.map((p) => p.Prefix) ?? [];
    let acctBase;
    try {
      const kids = await list(base);
      acctBase = kids.find((k) => k === `${base}${account}/`);
      if (!acctBase) {
        for (const org of kids.filter((k) => /\/o-[a-z0-9]+\/$/.test(k))) {
          const inner = await list(org);
          acctBase = inner.find((k) => k === `${org}${account}/`);
          if (acctBase) break;
        }
      }
    } catch (e) {
      report.push({ trail: t.Name, error: String(e.message).slice(0, 200) });
      continue;
    }
    if (!acctBase) {
      report.push({ trail: t.Name, note: "no log files for this account under the trail's prefix" });
      continue;
    }
    const rs = regions ?? (await list(`${acctBase}CloudTrail/`)).map((p) => p.split("/").at(-2));
    const ds = days(from, to);
    const jobs = rs.flatMap((r) => ds.map((d) => ({ r, d })));
    let copied = 0;
    for (const { r, d } of jobs.slice(0, 120)) {
      const prefix = `${acctBase}CloudTrail/${r}/${d.replace(/-/g, "/")}/`;
      const dest = path.join(aws.stateDir, "cloudtrail", t.S3BucketName, prefix);
      fs.mkdirSync(dest, { recursive: true });
      const res = await aws.run("s3", "sync", `s3://${t.S3BucketName}/${prefix}`, dest, "--only-show-errors");
      if (res.code === 0) copied++;
      const scan = scanLogFiles(dest, resource);
      files += scan.files;
      hits.push(...scan.hits);
    }
    report.push({ trail: t.Name, logging: status?.IsLogging ?? null, lastDelivery: delivered, regions: rs.length, days: ds.length, prefixesCopied: copied, ...(stale ? { stale } : {}), ...(jobs.length > 120 ? { note: `only the first 120 region-days were read of ${jobs.length}` } : {}) });
  }
  return { files, hits, trails: report };
}

export default async function ({ aws }, { resource, region, regions, days: back = 90, eventSource, eventName, deep = false, from, to } = {}) {
  if (!resource) throw new Error("resource is required: an id, a name or an ARN");
  const rs = (region ?? regions) ? String(region ?? regions).split(/[\s,]+/).filter(Boolean) : await aws.regions();
  const values = [String(resource)];
  if (/^arn:/.test(resource)) {
    const last = String(resource).split(/[/:]/).at(-1);
    if (last && last !== resource) values.push(last);
  }
  const window = Math.min(Number(back) || 90, 90);
  const lookups = values.map((v) => `ResourceName=${v}`);
  const names = eventName ? String(eventName).split(/[\s,]+/).filter(Boolean) : [];
  if (eventSource) lookups.push(`EventSource=${eventSource} containing "${values.at(-1)}"`);
  for (const n of names) lookups.push(`EventName=${n} containing "${values.at(-1)}"`);
  const coverage = [];
  const per = await aws.perRegion(
    async (r) => {
      const found = [];
      const take = (evs, what) => {
        found.push(...evs);
        if (evs.coverage?.capped) coverage.push({ region: r, lookup: what, scanned: evs.coverage.scanned, reachedBackTo: evs.coverage.from });
      };
      for (const v of values) take(await aws.trail(r, { attr: "ResourceName", value: v, days: window, max: 1000 }), `ResourceName=${v}`);
      if (eventSource) take(await aws.trail(r, { attr: "EventSource", value: eventSource, days: window, max: 3000, match: values.at(-1) }), `EventSource=${eventSource}`);
      for (const n of names) take(await aws.trail(r, { attr: "EventName", value: n, days: window, max: 2000, match: values.at(-1) }), `EventName=${n}`);
      return found;
    },
    { regions: rs },
  );
  const byKey = new Map();
  for (const p of per) for (const e of p.value ?? []) byKey.set(`${e.time}|${e.event}|${e.arn}|${e.region}`, e);
  const errors = per.filter((p) => p.error).map((p) => ({ region: p.region, error: p.error, hint: p.hint }));
  let events = [...byKey.values()].sort((a, b) => (String(a.time) < String(b.time) ? -1 : 1));
  const out = {
    resource,
    checked: { regions: rs.length, window: { days: window, from: new Date(Date.now() - window * 86400_000).toISOString().slice(0, 10) }, lookups },
  };
  if (deep) {
    if (!from) throw new Error("deep needs from (YYYY-MM-DD), the first day to read; the resource's creation date from inventory is a good start");
    const d = await deepSearch(aws, { resource: values.at(-1), from, to, regions: region || regions ? rs : null });
    out.checked.deep = { from, to: to ?? from, files: d.files ?? 0, trails: d.trails ?? [], ...(d.note ? { note: d.note } : {}) };
    for (const e of d.hits ?? []) byKey.set(`${e.time}|${e.event}|${e.arn}|${e.region}`, e);
    events = [...byKey.values()].sort((a, b) => (String(a.time) < String(b.time) ? -1 : 1));
  }
  out.creator = creatorOf(events);
  // Changes (not reads or role assumptions), newest last, and a count per event name for the rest.
  const routine = (e) => /^(Describe|List|Get|Head|Lookup|Search|BatchGet|AssumeRole|Decrypt|GenerateDataKey)/.test(e.event ?? "");
  out.changes = events.filter((e) => !routine(e)).slice(-40).map(({ resources, ...e }) => e);
  const counts = {};
  for (const e of events) {
    const c = (counts[e.event] ??= { count: 0, first: e.time, last: e.time, by: new Set() });
    c.count++;
    c.last = e.time;
    if (c.by.size < 4) c.by.add(e.role ?? e.user ?? e.arn);
  }
  out.eventCounts = Object.fromEntries(Object.entries(counts).sort((a, b) => b[1].count - a[1].count).slice(0, 25).map(([k, v]) => [k, { ...v, by: [...v.by].filter(Boolean) }]));
  out.total = events.length;
  if (errors.length) out.errors = errors;
  if (coverage.length) out.checked.capped = coverage.map((c) => ({ ...c, note: `stopped at ${c.scanned} events: this lookup covers only back to ${String(c.reachedBackTo).slice(0, 16)}` }));
  if (!out.creator) {
    out.note = events.length
      ? `CloudTrail has ${events.length} events naming it, but no create event: it was created before ${coverage.length ? "the oldest event scanned (see checked.capped)" : out.checked.window.from}${deep ? " or outside the window read" : ""}`
      : `no CloudTrail event names it in ${rs.length} regions since ${out.checked.window.from}`;
    if (!deep) out.note += ". lookup-events keeps 90 days: for an older resource, take its creation time from inventory and run again with deep: true, from: <that day>, which reads the trail's log files in S3";
    if (!eventSource && !names.length && !events.length) out.note += ". Some services (SageMaker, OpenSearch) index events by ARN or not at all: try the ARN, eventName (CreateEndpoint,DeleteEndpoint) or eventSource";
  }
  return out;
}
