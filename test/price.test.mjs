// Offline: the Price List lookup over small fixture files. fetch is a fake that serves the fixtures and counts calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import price from "../scripts/price.mjs";
import { resolveOffer, scanOffer, searchOffer, cachePath, download, BASE, OFFER_INDEX } from "../lib/pricelist.mjs";

const fx = (n) => path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", n);
const FILES = {
  [OFFER_INDEX]: "offer-index.json",
  [`${BASE}/offers/v1.0/aws/AmazonEC2/current/region_index.json`]: "ec2-region-index.json",
  [`${BASE}/offers/v1.0/aws/AmazonEC2/20261201195509/eu-west-2/index.json`]: "ec2-eu-west-2.json",
};
function fakeFetch() {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const f = FILES[url];
    if (!f) return new Response("nope", { status: 404 });
    return new Response(fs.readFileSync(fx(f)));
  };
  return { fn, calls };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ask-kit-aws-price-"));
const aws = (dir) => ({ stateDir: dir, homeRegion: async () => "eu-west-2" });

test("resolveOffer takes codes, names and aliases, and lists candidates when unsure", () => {
  const offers = JSON.parse(fs.readFileSync(fx("offer-index.json"), "utf8")).offers;
  assert.equal(resolveOffer(offers, "AmazonEC2").offer, "AmazonEC2");
  assert.equal(resolveOffer(offers, "amazonmacie").offer, "AmazonMacie");
  assert.equal(resolveOffer(offers, "macie").offer, "AmazonMacie");
  assert.equal(resolveOffer(offers, "nat gateway").offer, "AmazonEC2");
  assert.equal(resolveOffer(offers, "agentcore").offer, "AmazonBedrockAgentCore");
  assert.equal(resolveOffer(offers, "bedrock").offer, "AmazonBedrock", "an exact name beats longer codes that contain it");
  const amb = resolveOffer(offers, "glacier");
  assert.equal(amb.offer, "AmazonS3GlacierDeepArchive");
  const many = resolveOffer(offers, "bedrock agent");
  assert.equal(many.offer, "AmazonBedrockAgentCore");
  assert.equal(resolveOffer(offers, "amazon").offer, undefined);
  assert.ok(resolveOffer(offers, "amazon").candidates.length > 3);
  assert.deepEqual(resolveOffer(offers, "nonsense").candidates, []);
});

test("scanOffer reads products and terms across tiny chunks, braces and quotes inside strings included", async () => {
  for (const chunkSize of [7, 64, 1 << 20]) {
    const prods = [];
    const terms = [];
    const meta = await scanOffer(fx("ec2-eu-west-2.json"), { onProduct: (s, p) => prods.push(s), onTerms: (s) => terms.push(s), chunkSize });
    assert.deepEqual(prods, ["NAT1", "NAT2", "M5", "RES"], `chunk ${chunkSize}`);
    assert.deepEqual(terms, ["NAT1", "NAT2", "M5"], `chunk ${chunkSize}: only OnDemand`);
    assert.equal(meta.publicationDate, "2026-12-01T19:55:09Z");
  }
});

test("searchOffer needs every word and looks at usagetype, description, unit and attributes", async () => {
  const f = fx("ec2-eu-west-2.json");
  assert.equal((await searchOffer(f, ["natgateway-hours"])).total, 1);
  assert.equal((await searchOffer(f, ["NatGateway"])).total, 2);
  assert.equal((await searchOffer(f, ["per", "GB"])).rows[0].d.unit, "GB");
  assert.equal((await searchOffer(f, ["m5.large", "linux", "shared"])).total, 1);
  assert.equal((await searchOffer(f, ["m5.large", "windows"])).total, 0);
  assert.equal((await searchOffer(f, ["upfront"])).total, 0, "reserved terms are not read");
});

test("price answers with usagetype, unit, USD, publicationDate and the url it came from", async () => {
  const { fn, calls } = fakeFetch();
  const r = await price({ aws: aws(tmp()) }, { service: "nat gateway", region: "eu-west-2", match: "NatGateway-Hours", _io: { fetchFn: fn } });
  assert.equal(r.offer, "AmazonEC2");
  assert.equal(r.total, 1);
  assert.deepEqual(
    (({ usagetype, unit, usd, description }) => ({ usagetype, unit, usd, description }))(r.prices[0]),
    { usagetype: "EUW2-NatGateway-Hours", unit: "Hrs", usd: 0.049, description: "$0.049 per NAT Gateway Hour" },
  );
  assert.equal(r.publicationDate, "2026-12-01T19:55:09Z");
  assert.equal(r.url, `${BASE}/offers/v1.0/aws/AmazonEC2/20261201195509/eu-west-2/index.json`);
  assert.equal(calls.length, 3);
});

test("a second question reuses the cached files and a stale file is downloaded again", async () => {
  const dir = tmp();
  const { fn, calls } = fakeFetch();
  await price({ aws: aws(dir) }, { service: "AmazonEC2", region: "eu-west-2", match: ["nat"], _io: { fetchFn: fn } });
  const r2 = await price({ aws: aws(dir) }, { service: "AmazonEC2", region: "eu-west-2", match: ["m5.large"], _io: { fetchFn: fn } });
  assert.equal(calls.length, 3);
  assert.equal(r2.cached, true);
  assert.equal(r2.prices[0].usd, 0.111);
  const url = `${BASE}/offers/v1.0/aws/AmazonEC2/20261201195509/eu-west-2/index.json`;
  const old = new Date(Date.now() - 25 * 3600_000);
  fs.utimesSync(cachePath(path.join(dir, "pricelist"), url), old, old);
  const r3 = await price({ aws: aws(dir) }, { service: "AmazonEC2", region: "eu-west-2", match: "nat", _io: { fetchFn: fn } });
  assert.equal(r3.cached, false);
  assert.equal(calls.length, 4);
  const r4 = await price({ aws: aws(dir) }, { service: "AmazonEC2", region: "eu-west-2", match: "nat", fresh: true, _io: { fetchFn: fn } });
  assert.equal(r4.cached, false);
});

test("an ambiguous name, an unknown region and no match each say what to do", async () => {
  const { fn } = fakeFetch();
  const a = await price({ aws: aws(tmp()) }, { service: "amazon", _io: { fetchFn: fn } });
  assert.ok(a.candidates.includes("AmazonBedrock") && a.candidates.includes("AmazonMacie"));
  const r = await price({ aws: aws(tmp()) }, { service: "AmazonEC2", region: "mars-1", _io: { fetchFn: fn } });
  assert.deepEqual(r.regions, ["eu-west-2"]);
  const n = await price({ aws: aws(tmp()) }, { service: "AmazonEC2", region: "eu-west-2", match: "zzz", _io: { fetchFn: fn } });
  assert.equal(n.total, 0);
  assert.match(n.note, /nothing matched/);
  await assert.rejects(price({ aws: aws(tmp()) }, {}), /needs service/);
});

test("a failed download leaves no partial file", async () => {
  const dir = tmp();
  await assert.rejects(download("https://example.invalid/x.json", { dir, fetchFn: async () => new Response("x", { status: 503 }) }), /503/);
  assert.deepEqual(fs.readdirSync(dir), []);
});
