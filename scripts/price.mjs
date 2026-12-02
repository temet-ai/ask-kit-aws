import path from "node:path";
import { OFFER_INDEX, getJson, download, resolveOffer, searchOffer, shape, BASE } from "../lib/pricelist.mjs";

export const meta = {
  purpose:
    "What an AWS service costs in a region, from the public AWS Price List bulk files (no credentials, no account): the on-demand price dimensions whose usagetype, operation, description or attributes contain every word given, each with its usagetype, description, unit, USD price per unit, the offer's publicationDate and the exact URL it came from. Offer and region files are cached in the kit's state folder for a day, so asking again, or about the same service in the same region, costs no download. Prices are list prices, not the bill.",
  params: {
    service: "a Price List service code (AmazonEC2, AmazonMacie, AmazonBedrockAgentCore, AWSLambda, ...) or a name it resolves (\"nat gateway\", \"macie\", \"agentcore\"); with an unknown name the result lists candidates",
    region: "a region code (eu-west-2); default AWS_DEFAULT_REGION, else the profile's region, else us-east-1",
    match: "words that must all appear in the usagetype, operation, product family, attributes, description or unit, as an array or one string split on spaces (\"NatGateway-Hours\", \"per GB\", \"m5.large Linux Shared\"), optional",
    max: "price dimensions to return, optional (default 40; total always counts every match)",
    fresh: "true to download again even if the cached file is under a day old",
  },
  returns:
    "{service, offer, region, publicationDate, url, indexUrl, cached, total, truncated, prices:[{usagetype, operation, family, description, unit, usd, usdText, range?, attributes}], note?} or {candidates:[offerCode]} when the service name is ambiguous or {regions:[...]} when the service has no file for the region",
  example: 'await scripts.run("price", { service: "nat gateway", region: "eu-west-2", match: "NatGateway" })',
};

export default async function ({ aws }, { service, region, match, max = 40, fresh = false, _io = {} } = {}) {
  if (!service) throw new Error("price needs service: a Price List service code or a name such as \"nat gateway\"");
  const dir = path.join(aws.stateDir, "pricelist");
  const io = { dir, ...(fresh ? { maxAgeMs: 0 } : {}), ..._io };
  const reg = region ?? (await aws.homeRegion?.().catch(() => null)) ?? "us-east-1";
  const words = (Array.isArray(match) ? match : String(match ?? "").split(/\s+/)).filter(Boolean);

  const idx = await getJson(OFFER_INDEX, io);
  const { offer, candidates } = resolveOffer(idx.json.offers ?? {}, service);
  if (!offer) return { service, region: reg, candidates, note: candidates.length ? "several offers fit: run again with one of these codes as service" : "no Price List offer fits that name; indexUrl lists every offer code", indexUrl: OFFER_INDEX };

  const o = idx.json.offers[offer];
  const indexUrl = BASE + (o.currentRegionIndexUrl ?? `/offers/v1.0/aws/${offer}/current/region_index.json`);
  const ri = await getJson(indexUrl, io);
  const r = ri.json.regions?.[reg];
  if (!r) return { service, offer, region: reg, regions: Object.keys(ri.json.regions ?? {}).sort(), indexUrl, note: `${offer} has no price file for ${reg}; it may be priced in another region or globally` };
  const url = BASE + r.currentVersionUrl;
  const d = await download(url, io);
  const hit = await searchOffer(d.file, words, { max });
  const prices = hit.rows.slice(0, max).map(shape);
  prices.sort((a, b) => String(a.usagetype).localeCompare(String(b.usagetype)) || (a.usd ?? 0) - (b.usd ?? 0));
  return {
    service,
    offer,
    region: reg,
    publicationDate: hit.meta.publicationDate ?? ri.json.publicationDate ?? null,
    version: hit.meta.version ?? null,
    url,
    indexUrl,
    cached: d.cached,
    fileMB: Math.round(d.bytes / 1e5) / 10,
    total: hit.total,
    truncated: Math.max(0, hit.total - prices.length),
    prices,
    ...(hit.total === 0 ? { note: "nothing matched every word; try fewer or different words (a usagetype such as EUW2-NatGateway-Hours, or a word from the description)" } : {}),
  };
}
