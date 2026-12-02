// The manifest's `patterns` claim a question with no router model. Parse them as the host does (TOML
// literal strings, case-insensitive search) and check they claim this kit's bench questions and none
// of the other kits' bench questions found next to this folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const kitDir = path.join(here, "..");
const toml = fs.readFileSync(path.join(kitDir, "ask-kit.toml"), "utf8");
const block = toml.match(/^patterns = \[([\s\S]*?)^\]/m)[1];
const patterns = [...block.matchAll(/^\s*'([^']*)',?$/gm)].map((m) => new RegExp(m[1], "i"));
const claims = (q) => patterns.some((re) => re.test(q));
const bench = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "bench", "questions.json"), "utf8")).questions.filter((x) => x.q).map((x) => x.q);
  } catch {
    return [];
  }
};

test("patterns parse", () => assert.ok(patterns.length >= 3));

test("patterns claim this kit's bench questions", () => {
  for (const q of bench(kitDir)) assert.ok(claims(q), `aws should claim: ${q}`);
  for (const q of [
    "why does aws answer as the wrong account?",
    "which EC2 instances are running in eu-west-1?",
    "who created the NAT gateways in this AWS account?",
    "what did our AWS bill come to in March?",
    "is the sagemaker endpoint fraud-scorer still used?",
    "my aws sso login expired, which accounts can I reach?",
    "how much does Macie cost per GB in eu-west-2",
    "price of a NAT gateway hour in eu-west-2",
    "how much does a NAT gateway cost per hour in eu-west-2",
    "what is the list price of Bedrock AgentCore runtime in us-east-1?",
    "which usagetype prices EBS gp3 storage in eu-west-2? give the price list publication date",
  ]) assert.ok(claims(q), `aws should claim: ${q}`);
});

test("patterns leave other kits' questions alone", () => {
  const parent = path.join(kitDir, "..");
  const others = fs.readdirSync(parent).filter((d) => d.startsWith("ask-kit-") && path.join(parent, d) !== kitDir);
  let n = 0;
  for (const d of others) {
    for (const q of bench(path.join(parent, d))) {
      n++;
      assert.ok(!claims(q), `aws should leave ${d}'s question: ${q}`);
    }
  }
  for (const q of [
    "what does the AWS documentation say about S3 lifecycle rules?",
    "which regions offer Amazon Bedrock?",
    "which AWS regions offer Bedrock?",
    "how do AWS budgets work, according to the docs?",
    "where in the code do we call the S3 client?",
    "what does the terraform state say about the vpc?",
    "which containers are running?",
    "where in the code do we call SageMaker?",
    "where in the source do we read the AWS account id?",
    "which terraform module creates the NAT gateways?",
    "what does the CloudFormation template in this repository define?",
    "which commit changed the deploy script?",
    "what did the last session find out about costs?",
    "what does the pricing page of the docs say about Macie?",
    "where in the code do we compute the price of a NAT gateway in eu-west-2?",
    "how much does it cost to subscribe to Netflix?",
  ]) assert.ok(!claims(q), `aws should leave: ${q}`);
  if (others.length) assert.ok(n > 0, "found other kits' bench questions");
  console.log(`checked ${n} bench questions of ${others.length} other kits`);
});
