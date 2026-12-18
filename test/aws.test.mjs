// Offline: the read/change classifier, the credential and never-ending refusals, masking, the environment the CLI gets,
// and credentials/SSO handling over a made-up home folder. No aws process runs: the executor is replaced.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classify, parseCommand, s3Paths, mask, redact, hintFor, parseIni, makeAws, parseTrailEvent } from "../aws.mjs";

const STATE = path.join(os.tmpdir(), "ask-kit-aws-test-state");
const c = (args) => classify(args, { state: STATE });
const refused = (args, re) => assert.throws(() => c(args), re, args.join(" "));

test("parseCommand skips global options anywhere before the operation", () => {
  assert.deepEqual(parseCommand(["--region", "eu-west-1", "ec2", "describe-instances", "--filters", "x"]), { service: "ec2", op: "describe-instances", rest: ["--filters", "x"] });
  assert.deepEqual(parseCommand(["--no-paginate", "s3", "--profile", "p", "ls"]), { service: "s3", op: "ls", rest: [] });
  assert.deepEqual(parseCommand(["--version"]), { service: null, op: null, rest: [] });
});

test("reads", () => {
  for (const a of [
    ["sts", "get-caller-identity"],
    ["ec2", "describe-instances", "--region", "eu-west-1"],
    ["ec2", "describe-volumes", "--filters", "Name=status,Values=available"],
    ["eks", "list-clusters"],
    ["sagemaker", "list-endpoints"],
    ["sagemaker", "batch-get-metrics"].slice(0, 2),
    ["opensearchserverless", "batch-get-collection", "--ids", "abc"],
    ["s3api", "head-object", "--bucket", "example-bucket", "--key", "k"],
    ["s3api", "list-objects-v2", "--bucket", "example-bucket"],
    ["s3", "ls", "s3://example-bucket/"],
    ["cloudtrail", "lookup-events"],
    ["dynamodb", "scan", "--table-name", "t"],
    ["dynamodb", "query", "--table-name", "t"],
    ["s3api", "select-object-content", "--bucket", "b"],
    ["iam", "simulate-principal-policy", "--policy-source-arn", "arn:aws:iam::123456789012:role/r"],
    ["logs", "filter-log-events", "--log-group-name", "g"],
    ["logs", "tail", "/aws/lambda/fn", "--since", "1h"],
    ["logs", "start-query", "--log-group-name", "g"],
    ["iam", "generate-credential-report"],
    ["iam", "get-credential-report"],
    ["iam", "generate-service-last-accessed-details", "--arn", "x"],
    ["ce", "get-cost-and-usage"],
    ["resourcegroupstaggingapi", "search-resources"].slice(0, 2),
    ["configure", "list"],
    ["configure", "list-profiles"],
    ["configure", "get", "region"],
    ["ec2", "help"],
    ["help"],
    ["--version"],
    ["ec2", "run-instances", "--generate-cli-skeleton"],
    ["ssm", "get-parameter", "--name", "/app/plain"],
    ["s3", "cp", "s3://example-bucket/AWSLogs/x.json.gz", path.join(STATE, "cloudtrail", "x.json.gz")],
    ["s3", "sync", "s3://example-bucket/AWSLogs/", path.join(STATE, "cloudtrail"), "--only-show-errors"],
    ["s3", "cp", "s3://example-bucket/a.txt", "-"],
    ["s3api", "get-object", "--bucket", "example-bucket", "--key", "a", path.join(STATE, "a")],
    ["s3api", "get-object", "--bucket", "example-bucket", "--key", "a", "/dev/stdout"],
  ]) assert.equal(c(a), "read", a.join(" "));
});

test("every acting verb is a change", () => {
  const ops = [
    ["ec2", "run-instances"], ["ec2", "terminate-instances"], ["ec2", "stop-instances"], ["ec2", "start-instances"], ["ec2", "reboot-instances"],
    ["ec2", "modify-instance-attribute"], ["ec2", "create-tags"], ["ec2", "delete-tags"], ["ec2", "attach-volume"], ["ec2", "detach-volume"],
    ["ec2", "associate-address"], ["ec2", "disassociate-address"], ["ec2", "release-address"], ["ec2", "allocate-address"], ["ec2", "delete-volume"],
    ["ec2", "delete-nat-gateway"], ["ec2", "create-snapshot"], ["ec2", "authorize-security-group-ingress"], ["ec2", "revoke-security-group-ingress"],
    ["sagemaker", "delete-endpoint"], ["sagemaker", "update-endpoint"], ["sagemaker", "create-endpoint"], ["sagemaker", "stop-notebook-instance"],
    ["sagemaker", "add-tags"], ["sagemaker", "delete-tags"], ["eks", "delete-cluster"], ["eks", "tag-resource"], ["eks", "untag-resource"],
    ["rds", "stop-db-instance"], ["rds", "delete-db-instance"], ["rds", "modify-db-instance"], ["lambda", "invoke"], ["lambda", "update-function-code"],
    ["iam", "put-role-policy"], ["iam", "attach-role-policy"], ["iam", "detach-role-policy"], ["iam", "create-access-key"], ["iam", "delete-user"],
    ["s3api", "put-object"], ["s3api", "delete-object"], ["s3api", "put-bucket-tagging"], ["s3api", "delete-bucket"],
    ["cloudformation", "deploy"], ["cloudformation", "delete-stack"], ["cloudformation", "update-stack"],
    ["ssm", "send-command"], ["sqs", "receive-message"], ["sns", "publish"], ["events", "enable-rule"], ["events", "disable-rule"],
    ["dynamodb", "execute-statement"], ["athena", "start-query-execution"], ["bedrock-runtime", "invoke-model"], ["kms", "encrypt"],
    ["configure", "set", "region", "eu-west-1"], ["configure", "import", "--csv", "file://x"], ["sso", "logout"], ["opensearchserverless", "batch-delete"],
    ["ecs", "update-service"], ["ecs", "run-task"], ["autoscaling", "set-desired-capacity"],
  ];
  for (const a of ops) assert.equal(c(a), "change", a.join(" "));
});

test("s3 copies are reads only from S3 into the state folder", () => {
  assert.equal(c(["s3", "cp", "./a.txt", "s3://example-bucket/a.txt"]), "change");
  assert.equal(c(["s3", "cp", "s3://example-bucket/a.txt", "/home/someone/a.txt"]), "change");
  assert.equal(c(["s3", "cp", "s3://example-bucket/a", "s3://example-bucket/b"]), "change");
  assert.equal(c(["s3", "cp", "s3://example-bucket/a", path.join(STATE, "..", "elsewhere")]), "change");
  assert.equal(c(["s3", "sync", "s3://example-bucket/", "./local"]), "change");
  assert.equal(c(["s3", "sync", path.join(STATE, "x"), "s3://example-bucket/"]), "change");
  assert.equal(c(["s3", "cp", "--exclude", "*", "--include", "*.gz", "s3://example-bucket/p/", path.join(STATE, "p"), "--recursive"]), "read");
  for (const op of ["mv", "rm", "mb", "rb", "website"]) assert.equal(c(["s3", op, "s3://example-bucket/x"]), "change", op);
  assert.equal(c(["s3api", "get-object", "--bucket", "b", "--key", "k", "/tmp/out"]), "change");
  assert.deepEqual(s3Paths(["--exclude", "*", "s3://b/p/", "/x", "--recursive", "--sse", "AES256"]), ["s3://b/p/", "/x"]);
});

test("output that is a credential is refused", () => {
  const secret = /not allowed: .*(credential|secret|password|token|key|plaintext|presigned|session token)/i;
  for (const a of [
    ["configure", "export-credentials"],
    ["configure", "export-credentials", "--format", "env"],
    ["configure", "get", "aws_secret_access_key"],
    ["configure", "get", "aws_session_token"],
    ["configure", "get", "aws_access_key_id"],
    ["sts", "get-session-token"],
    ["sts", "assume-role", "--role-arn", "arn:aws:iam::123456789012:role/r", "--role-session-name", "s"],
    ["sts", "assume-role-with-saml"],
    ["sts", "assume-role-with-web-identity"],
    ["sts", "get-federation-token", "--name", "n"],
    ["sso", "get-role-credentials", "--role-name", "r", "--account-id", "123456789012", "--access-token", "x"],
    ["secretsmanager", "get-secret-value", "--secret-id", "s"],
    ["secretsmanager", "batch-get-secret-value", "--secret-id-list", "s"],
    ["ssm", "get-parameter", "--name", "/p", "--with-decryption"],
    ["ssm", "get-parameters", "--names", "/p", "--with-decryption"],
    ["ssm", "get-parameters-by-path", "--path", "/", "--with-decryption"],
    ["ssm", "get-parameter-history", "--name", "/p", "--with-decryption"],
    ["ecr", "get-login-password"],
    ["ecr", "get-authorization-token"],
    ["ecr-public", "get-login-password"],
    ["eks", "get-token", "--cluster-name", "c"],
    ["rds", "generate-db-auth-token", "--hostname", "h", "--port", "5432", "--username", "u"],
    ["codeartifact", "get-authorization-token", "--domain", "d"],
    ["codeartifact", "login", "--tool", "npm"],
    ["kms", "decrypt", "--ciphertext-blob", "fileb://x"],
    ["kms", "generate-data-key", "--key-id", "k"],
    ["redshift", "get-cluster-credentials"],
    ["ec2", "get-password-data", "--instance-id", "i-0123456789abcdef0"],
    ["s3", "presign", "s3://example-bucket/a"],
    ["--debug", "sts", "get-caller-identity"],
  ]) refused(a, secret);
});

test("what never ends or needs a person is refused", () => {
  for (const a of [
    ["ec2", "wait", "instance-running", "--instance-ids", "i-1"],
    ["cloudformation", "wait", "stack-create-complete"],
    ["logs", "tail", "/aws/lambda/fn", "--follow"],
    ["logs", "tail", "/aws/lambda/fn", "-f"],
    ["logs", "start-live-tail", "--log-group-identifiers", "g"],
    ["ssm", "start-session", "--target", "i-1"],
    ["ecs", "execute-command", "--cluster", "c", "--task", "t", "--interactive", "--command", "sh"],
    ["ec2-instance-connect", "ssh", "--instance-id", "i-1"],
    ["sso", "login"],
    ["sso", "login", "--sso-session", "corp"],
    ["login"],
    ["configure", "sso"],
    ["configure", "sso-session"],
    ["sts", "get-caller-identity", "--cli-auto-prompt"],
  ]) refused(a, /not allowed: .*(never|person|interactive|polls|browser|wizard|tunnel|shell|type)/i);
  assert.throws(() => c(["sso", "login"]), /human must run `aws sso login`/);
});

test("a change is refused without act and allowed with it; --profile is added", async () => {
  const calls = [];
  const exec = async (args, o) => (calls.push({ args, env: o.env }), { code: 0, out: "{}", err: "" });
  const ro = makeAws({ settings: { AWS_PROFILE: "lab" }, executor: exec, env: { PATH: "/usr/bin" } });
  assert.throws(() => ro.plan(["ec2", "terminate-instances", "--instance-ids", "i-1"]), /not in this ask: aws ec2 terminate-instances .*act: true/);
  await assert.rejects(ro.run("sagemaker", "delete-endpoint", "--endpoint-name", "x"), /not in this ask/);
  assert.equal(calls.length, 0, "a refused call never reaches the CLI");
  assert.deepEqual(ro.plan(["ec2", "describe-instances"]), { args: ["ec2", "describe-instances", "--profile", "lab"], change: false });
  assert.deepEqual(ro.plan(["ec2", "describe-instances", "--profile", "other"]).args, ["ec2", "describe-instances", "--profile", "other"]);
  const rw = makeAws({ settings: {}, act: true, executor: exec, env: { PATH: "/usr/bin" } });
  assert.deepEqual(rw.plan(["ec2", "terminate-instances", "--instance-ids", "i-1"]), { args: ["ec2", "terminate-instances", "--instance-ids", "i-1"], change: true });
  assert.throws(() => rw.plan(["secretsmanager", "get-secret-value", "--secret-id", "s"]), /not allowed/, "act never unlocks a credential");
  assert.throws(() => rw.plan(["sso", "login"]), /not allowed/, "act never unlocks a sign-in");
});

test("with a profile, static keys leave the child environment and the note says so", async () => {
  const seen = [];
  const exec = async (args, o) => (seen.push(o.env), { code: 0, out: '{"Account":"123456789012","Arn":"arn:aws:sts::123456789012:assumed-role/Admin/jo"}', err: "" });
  const env = { PATH: "/usr/bin", AWS_ACCESS_KEY_ID: "AKIA" + "ABCDEFGHIJKLMNOP", AWS_SECRET_ACCESS_KEY: "abcdEFGHijklMNOPqrst" + "UVWXyz0123456789+/AB", AWS_PROFILE: "lab", AWS_REGION: "eu-west-1" };
  const aws = makeAws({ settings: { AWS_PROFILE: "lab" }, executor: exec, env });
  await aws.json("sts", "get-caller-identity");
  const e = seen[0];
  for (const k of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"]) assert.equal(e[k], undefined, k);
  assert.equal(e.AWS_REGION, "eu-west-1");
  assert.equal(e.AWS_PAGER, "");
  assert.equal(e.AWS_CLI_AUTO_PROMPT, "off");
  assert.match(aws.envNote, /--profile lab; AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY are in the environment and dropped/);
  const bare = makeAws({ settings: {}, executor: exec, env });
  await bare.json("sts", "get-caller-identity");
  assert.equal(seen[1].AWS_ACCESS_KEY_ID, "AKIA" + "ABCDEFGHIJKLMNOP", "without a profile the environment is left alone");
  assert.match(bare.envNote, /static keys before any profile/);
});

test("masking", () => {
  const t = mask(
    [
      "key AKIAIOSFODNN7EXAMPLE and ASIAXYZ1234567890ABC",
      "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "SecretAccessKey wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY end",
      "token IQoJb3JpZ2luX2VjEJr//////////wEaCXVzLWVhc3QtMSJHMEUCIQDexampleexampleexampleexample=",
      "https://example-bucket.s3.amazonaws.com/a?X-Amz-Algorithm=AWS4&X-Amz-Credential=AKIA%2F20261201&X-Amz-Signature=abcdef0123456789&X-Amz-Security-Token=FwoGZXIvYXdz",
      "Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/x, Signature=deadbeef",
      "export AWS_SESSION_TOKEN=abc123",
      "--access-token aoaAAAAAGexampletoken",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
      "commit 3f786850e387550fdab836ed7e6dc881de23001b stays",
      "etag d41d8cd98f00b204e9800998ecf8427e stays",
      "arn:aws:iam::123456789012:role/Admin stays",
    ].join("\n"),
  );
  assert.doesNotMatch(t, /IOSFODNN7|XYZ1234567890|wJalrXUtnFEMI|IQoJb3JpZ2luX2VjEJr|abcdef0123456789|deadbeef|abc123|aoaAAAAAG|MIIEow/);
  assert.match(t, /AKIA\*\*\*MPLE/);
  assert.match(t, /3f786850e387550fdab836ed7e6dc881de23001b stays/);
  assert.match(t, /d41d8cd98f00b204e9800998ecf8427e stays/);
  assert.match(t, /arn:aws:iam::123456789012:role\/Admin stays/);
  assert.equal(mask("exact secret-value-here", ["secret-value-here"]), "exact ***");
});

test("redact masks credential fields in JSON and keeps pagination and ids", () => {
  const r = redact({
    Credentials: { AccessKeyId: "ASIAXYZ1234567890ABC", SecretAccessKey: "s", SessionToken: "t", Expiration: "2026-12-01T00:00:00Z" },
    NextToken: "page-2",
    KmsKeyId: "arn:aws:kms:eu-west-1:123456789012:key/abc",
    SecretArn: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:x",
    MasterUserPassword: "hunter2",
    Environment: { Variables: { DB_PASSWORD: "p", API_KEY: "k", LOG_LEVEL: "debug" } },
    containerDefinitions: [{ environment: [{ Name: "SECRET_TOKEN", Value: "v" }, { Name: "REGION", Value: "eu-west-1" }] }],
  });
  assert.equal(r.Credentials.SecretAccessKey, "***");
  assert.equal(r.Credentials.SessionToken, "***");
  assert.equal(r.Credentials.AccessKeyId, "ASIA***0ABC");
  assert.equal(r.Credentials.Expiration, "2026-12-01T00:00:00Z");
  assert.equal(r.NextToken, "page-2");
  assert.match(r.KmsKeyId, /^arn:aws:kms/);
  assert.match(r.SecretArn, /^arn:aws:secretsmanager/);
  assert.equal(r.MasterUserPassword, "***");
  assert.deepEqual(r.Environment.Variables, { DB_PASSWORD: "***", API_KEY: "***", LOG_LEVEL: "debug" });
  assert.equal(r.containerDefinitions[0].environment[0].Value, "***");
  assert.equal(r.containerDefinitions[0].environment[1].Value, "eu-west-1");
});

test("run masks output and the journal line", async () => {
  const pushed = [];
  const exec = async () => ({ code: 0, out: "line with AKIAIOSFODNN7EXAMPLE and X-Amz-Signature=abc123def", err: "" });
  const aws = makeAws({ settings: {}, executor: exec, env: { PATH: "/usr/bin" }, push: (x) => pushed.push(x) });
  const r = await aws.run("s3", "ls", "s3://example-bucket/");
  assert.doesNotMatch(r.out, /IOSFODNN7|abc123def/);
  assert.equal(pushed[0].kind, "aws");
  assert.match(pushed[0].detail, /^aws s3 ls s3:\/\/example-bucket\//);
});

test("hints say what a person must do", () => {
  assert.match(hintFor("Error when retrieving token from sso: Token has expired and refresh failed", { ssoSession: "corp" }), /human must run `aws sso login --sso-session corp`/);
  assert.match(hintFor("An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation"), /not valid AWS keys/);
  assert.match(hintFor("Unable to locate credentials"), /no credentials/);
  assert.match(hintFor("Could not connect to the endpoint URL: https://x"), /no endpoint in that region/);
  assert.equal(hintFor("something else"), null);
  const aws = makeAws({ settings: {}, executor: async () => ({ code: 255, out: "", err: "aws: [ERROR]: Token has expired and refresh failed" }), env: { PATH: "/usr/bin" } });
  return assert.rejects(aws.json("ec2", "describe-instances"), /human must run `aws sso login/);
});

test("parseIni keeps names and drops secret values", () => {
  const ini = parseIni("[default]\nregion = eu-west-1\naws_secret_access_key = s3cr3t\n# c\n[profile lab]\nsso_session = corp\ncredential_process = /bin/x --token y\n");
  assert.deepEqual(ini, { default: { region: "eu-west-1", aws_secret_access_key: "(set)" }, "profile lab": { sso_session: "corp", credential_process: "(set)" } });
});

// A made-up home folder: one SSO profile, one static-key profile, an SSO token cache.
function fakeHome({ expiresAt, registrationExpiresAt = "2099-01-01T00:00:00Z", refresh = true }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ask-kit-aws-home-"));
  fs.mkdirSync(path.join(home, ".aws", "sso", "cache"), { recursive: true });
  fs.writeFileSync(path.join(home, ".aws", "config"), "[sso-session corp]\nsso_start_url = https://acme.awsapps.com/start\nsso_region = eu-west-1\n[profile lab]\nsso_session = corp\nsso_account_id = 123456789012\nsso_role_name = ReadOnly\nregion = eu-west-2\n[profile ci]\nregion = us-east-1\n");
  fs.writeFileSync(path.join(home, ".aws", "credentials"), "[ci]\naws_access_key_id = AKIA" + "ABCDEFGHIJKLMNOP\naws_secret_access_key = abcdEFGHijklMNOPqrst" + "UVWXyz0123456789+/AB\n");
  const key = crypto.createHash("sha1").update("corp").digest("hex");
  fs.writeFileSync(path.join(home, ".aws", "sso", "cache", key + ".json"), JSON.stringify({ startUrl: "https://acme.awsapps.com/start", region: "eu-west-1", accessToken: "aoaSSOTOKENexample1234567890", expiresAt, ...(refresh ? { refreshToken: "aorREFRESHexample123", registrationExpiresAt } : {}) }));
  return home;
}

test("credentials explains which source wins, with names only", async () => {
  const home = fakeHome({ expiresAt: "2099-01-01T00:00:00Z" });
  const env = { PATH: "/usr/bin", AWS_ACCESS_KEY_ID: "AKIA" + "ZZZZZZZZZZZZZZZZ", AWS_SECRET_ACCESS_KEY: "zzzzEFGHijklMNOPqrst" + "UVWXyz0123456789+/AB", AWS_PROFILE: "lab" };
  const exec = async (args, o) => {
    if (args.includes("--profile")) return { code: 0, out: JSON.stringify({ Account: "123456789012", Arn: "arn:aws:sts::123456789012:assumed-role/ReadOnly/jo" }), err: "" };
    if (o.env.AWS_ACCESS_KEY_ID) return { code: 254, out: "", err: "aws: [ERROR]: An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation: The security token included in the request is invalid." };
    return { code: 0, out: "{}", err: "" };
  };
  const aws = makeAws({ settings: { AWS_PROFILE: "lab" }, executor: exec, env, home });
  const r = await aws.credentials({ all: true });
  assert.equal(r.bareCall.source, "environment keys");
  assert.match(r.bareCall.why, /before AWS_PROFILE=lab/);
  assert.match(r.bareCall.identity.hint, /not valid AWS keys/);
  assert.equal(r.kit.source, "profile lab");
  assert.equal(r.kit.identity.account, "123456789012");
  assert.deepEqual(r.env.staticKeys, ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
  assert.deepEqual(r.profiles.map((p) => [p.name, p.kind]), [["ci", "static keys in the credentials file"], ["lab", "sso"]]);
  assert.equal(r.sso.lab.session, "corp");
  assert.equal(r.sso.lab.token.expired, false);
  assert.equal(r.sso.lab.token.registrationExpiresAt, "2099-01-01T00:00:00Z");
  const text = JSON.stringify(r);
  assert.doesNotMatch(text, /ZZZZZZZZZZ|zzzzEFGH|aoaSSOTOKEN|aorREFRESH|abcdEFGH/);
});

test("an expired SSO token names the login command", async () => {
  const home = fakeHome({ expiresAt: "2020-01-01T00:00:00Z", refresh: false });
  const aws = makeAws({ settings: { AWS_PROFILE: "lab" }, executor: async () => ({ code: 0, out: "{}", err: "" }), env: { PATH: "/usr/bin" }, home });
  const s = aws.ssoFor("lab");
  assert.equal(s.token.expired, true);
  assert.match(s.note, /human must run `aws sso login --sso-session corp`/);
  await assert.rejects(aws.ssoAccounts(), /human must run `aws sso login --sso-session corp`/);
});

test("ssoAccounts lists accounts and roles and never shows the token", async () => {
  const home = fakeHome({ expiresAt: "2099-01-01T00:00:00Z" });
  const pushed = [];
  const exec = async (args) => {
    if (args[1] === "list-accounts") return { code: 0, out: JSON.stringify({ accountList: [{ accountId: "123456789012", accountName: "acme-lab" }, { accountId: "210987654321", accountName: "acme-prod" }] }), err: "" };
    if (args[1] === "list-account-roles") return { code: 0, out: JSON.stringify({ roleList: [{ roleName: args[3] === "123456789012" ? "Admin" : "ReadOnly" }] }), err: "" };
    return { code: 1, out: "", err: "unexpected" };
  };
  const aws = makeAws({ settings: { AWS_PROFILE: "lab" }, executor: exec, env: { PATH: "/usr/bin" }, home, push: (x) => pushed.push(x) });
  const r = await aws.ssoAccounts();
  assert.equal(r.count, 2);
  assert.deepEqual(r.accounts.map((a) => [a.id, a.roles]), [["123456789012", ["Admin"]], ["210987654321", ["ReadOnly"]]]);
  assert.doesNotMatch(JSON.stringify(r) + JSON.stringify(pushed), /aoaSSOTOKEN/);
  assert.match(pushed[0].detail, /--access-token \*\*\*/);
});

test("metrics batches queries and reports totals and first/last non-zero days", async () => {
  let file;
  const exec = async (args) => {
    file = args[args.indexOf("--metric-data-queries") + 1].replace("file://", "");
    const qs = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(qs[0].MetricStat.Metric.Dimensions[0].Name, "EndpointName");
    return { code: 0, out: JSON.stringify({ MetricDataResults: [{ Id: qs[0].Id, Timestamps: ["2026-11-03T00:00:00Z", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z"], Values: [5, 0, 26] }, { Id: qs[1].Id, Timestamps: [], Values: [] }] }), err: "" };
  };
  const aws = makeAws({ settings: {}, executor: exec, env: { PATH: "/usr/bin", ASK_KIT_AWS_STATE: path.join(os.tmpdir(), "ask-kit-aws-test-state-m") } });
  const r = await aws.metrics("eu-west-1", [
    { namespace: "AWS/SageMaker", metric: "Invocations", dimensions: { EndpointName: "ep", VariantName: "AllTraffic" } },
    { namespace: "AWS/SageMaker", metric: "Invocations", dimensions: { EndpointName: "ep", VariantName: "Blue" } },
  ]);
  assert.deepEqual([r[0].total, r[0].points, r[0].first, r[0].last, r[0].max], [31, 3, "2026-11-02T00:00:00Z", "2026-11-03T00:00:00Z", 26]);
  assert.deepEqual([r[1].total, r[1].points, r[1].first], [0, 0, null]);
  assert.equal(fs.existsSync(file), false, "the query file is removed");
});

test("trail parses events and reports when a scan was capped", async () => {
  const ev = (name, t) => ({ EventName: name, EventTime: t, EventSource: "ec2.amazonaws.com", Username: "jo", CloudTrailEvent: JSON.stringify({ eventName: name, awsRegion: "eu-west-1", userIdentity: { type: "AssumedRole", arn: "arn:aws:sts::123456789012:assumed-role/Admin/jo", sessionContext: { sessionIssuer: { userName: "Admin" } } }, userAgent: "aws-cli/2" }) });
  const exec = async () => ({ code: 0, out: JSON.stringify({ Events: [ev("TerminateInstances", "2026-11-30T10:00:00Z"), ev("RunInstances", "2026-11-01T10:00:00Z")] }), err: "" });
  const aws = makeAws({ settings: {}, executor: exec, env: { PATH: "/usr/bin" } });
  const r = await aws.trail("eu-west-1", { value: "i-1", max: 2 });
  assert.equal(r.length, 2);
  assert.deepEqual([r[1].event, r[1].role, r[1].type, r[1].region], ["RunInstances", "Admin", "AssumedRole", "eu-west-1"]);
  assert.equal(r.coverage.capped, true);
  assert.equal(r.coverage.from, "2026-11-01T10:00:00Z");
  const p = parseTrailEvent({ eventName: "CreateBucket", eventTime: "2026-01-01T00:00:00Z", awsRegion: "us-east-1", userIdentity: { type: "IAMUser", userName: "ci", arn: "arn:aws:iam::123456789012:user/ci" } });
  assert.deepEqual([p.event, p.user, p.region], ["CreateBucket", "ci", "us-east-1"]);
});

test("regions come from AWS_REGIONS, else the account, else describe-regions", async () => {
  const fixed = makeAws({ settings: { AWS_REGIONS: "eu-west-1, us-east-1" }, executor: async () => assert.fail("no call"), env: { PATH: "/usr/bin" } });
  assert.deepEqual(await fixed.regions(), ["eu-west-1", "us-east-1"]);
  const exec = async (args) => (args[0] === "account" ? { code: 254, out: "", err: "AccessDeniedException" } : { code: 0, out: JSON.stringify({ Regions: [{ RegionName: "us-west-2" }, { RegionName: "eu-west-1" }] }), err: "" });
  const aws = makeAws({ settings: {}, executor: exec, env: { PATH: "/usr/bin" } });
  assert.deepEqual(await aws.regions(), ["eu-west-1", "us-west-2"]);
  const per = await aws.perRegion(async (r) => {
    if (r === "us-west-2") throw new Error("boom");
    return r.length;
  });
  assert.deepEqual(per, [{ region: "eu-west-1", value: 9 }, { region: "us-west-2", error: "boom", hint: null }]);
});
