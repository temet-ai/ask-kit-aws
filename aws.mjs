// A client for AWS through the `aws` CLI v2: what an account holds in every region, what it costs,
// who did what (CloudTrail), whether something is still used (CloudWatch), and which identity the
// CLI runs as and why. It reads freely and, when the caller asked for a change, acts: whatever the
// CLI can do with the user's credentials.
//
// Three checks on every call. A call that changes anything (in AWS, or a file outside the kit's own
// state folder) needs `act`; answers go to a cloud model, so output never carries a credential
// (key ids, secret keys, session tokens and presigned URL signatures are masked, and commands whose
// purpose is to print a credential are refused); and what never ends or waits for a person
// (`wait`, `logs tail --follow`, `ssm start-session`, `sso login`, ...) is refused.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Not ask-kit's own state folder for the kit (…/ask-kit/aws holds its journals and REPL snapshots).
export const stateDir = (env = process.env) => env.ASK_KIT_AWS_STATE || path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "ask-kit-aws");

const deny = (why) => {
  throw new Error(`not allowed: ${why}`);
};
const notInThisAsk = (what) => {
  throw new Error(`not in this ask: ${what} changes things, and the caller did not ask for a change (act: true), so nothing was done. Answer what you can, and say that this needs \`ask\` with act: true. Do not look for another way to do it.`);
};

// ---- parsing an aws command line ----

// Global options that take a value, and global flags. Before the service and operation only these appear.
const GLOBAL_VALUE = new Set(["--region", "--profile", "--output", "--query", "--endpoint-url", "--cli-read-timeout", "--cli-connect-timeout", "--color", "--ca-bundle", "--cli-binary-format"]);

/** Split `aws <args>` into service, operation and the rest. Global options may come anywhere. */
export function parseCommand(a) {
  const head = [];
  const rest = [];
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (head.length < 2) {
      if (x.startsWith("--")) {
        if (GLOBAL_VALUE.has(x)) i++;
        continue;
      }
      head.push(x);
    } else rest.push(x);
  }
  return { service: head[0] ?? null, op: head[1] ?? null, rest };
}

const has = (a, ...names) => a.some((x) => names.some((n) => x === n || x.startsWith(n + "=")));
const valueOf = (a, name) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i] === name) return a[i + 1];
    if (a[i].startsWith(name + "=")) return a[i].slice(name.length + 1);
  }
  return undefined;
};

// `aws s3` options that take no value; every other --option takes one.
const S3_FLAGS = new Set(["--recursive", "--dryrun", "--quiet", "--only-show-errors", "--no-progress", "--follow-symlinks", "--no-follow-symlinks", "--no-guess-mime-type", "--delete", "--exact-timestamps", "--size-only", "--force-glacier-transfer", "--ignore-glacier-warnings", "--human-readable", "--summarize", "--no-paginate", "--debug", "--no-sign-request", "--no-verify-ssl", "--copy-props", "--checksum-mode", "--no-overwrite"]);
/** The paths of an `aws s3 cp|mv|sync|rm ...` call, in order. */
export function s3Paths(rest) {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i];
    if (x.startsWith("--")) {
      if (!S3_FLAGS.has(x) && !x.includes("=")) i++;
      continue;
    }
    out.push(x);
  }
  return out;
}

const inside = (p, dir) => {
  if (!p || !dir) return false;
  const r = path.relative(path.resolve(dir), path.resolve(p));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};

// Operations whose purpose is to print a credential, as "service op".
const SECRET_OPS = new Map([
  ["configure export-credentials", "it prints the credentials themselves"],
  ["sts get-session-token", "it returns temporary credentials"],
  ["sts assume-role", "it returns temporary credentials"],
  ["sts assume-role-with-saml", "it returns temporary credentials"],
  ["sts assume-role-with-web-identity", "it returns temporary credentials"],
  ["sts assume-root", "it returns temporary credentials"],
  ["sts get-federation-token", "it returns temporary credentials"],
  ["sso get-role-credentials", "it returns temporary credentials"],
  ["sso-oidc create-token", "it returns an access token"],
  ["sso-oidc create-token-with-iam", "it returns an access token"],
  ["secretsmanager get-secret-value", "it prints a secret"],
  ["secretsmanager batch-get-secret-value", "it prints secrets"],
  ["ecr get-login-password", "it prints a registry password"],
  ["ecr get-login", "it prints a registry password"],
  ["ecr get-authorization-token", "it returns a registry token"],
  ["ecr-public get-login-password", "it prints a registry password"],
  ["ecr-public get-authorization-token", "it returns a registry token"],
  ["eks get-token", "it prints a cluster token"],
  ["rds generate-db-auth-token", "it prints a database password"],
  ["codeartifact get-authorization-token", "it returns a repository token"],
  ["codeartifact login", "it writes a repository token into a package manager's config"],
  ["kms decrypt", "it returns decrypted plaintext"],
  ["kms generate-data-key", "it returns a plaintext data key"],
  ["kms generate-data-key-pair", "it returns a plaintext private key"],
  ["redshift get-cluster-credentials", "it returns database credentials"],
  ["redshift get-cluster-credentials-with-iam", "it returns database credentials"],
  ["redshift-serverless get-credentials", "it returns database credentials"],
  ["cognito-identity get-credentials-for-identity", "it returns temporary credentials"],
  ["cognito-identity get-open-id-token", "it returns a token"],
  ["cognito-identity get-open-id-token-for-developer-identity", "it returns a token"],
  ["ec2 get-password-data", "it returns an instance's administrator password"],
  ["lightsail get-instance-access-details", "it returns a key or password for an instance"],
  ["lightsail download-default-key-pair", "it returns a private key"],
  ["s3 presign", "a presigned URL is a credential"],
]);
const SSM_DECRYPT = new Set(["get-parameter", "get-parameters", "get-parameters-by-path", "get-parameter-history"]);

// Operations that never end or need a person, as "service op".
const NEVER_ENDS = new Map([
  ["sso login", "it opens a browser for a person to sign in: the human must run `aws sso login` (with --sso-session <name> or --profile <name>) in a terminal"],
  ["login", "it opens a browser for a person to sign in: the human must run `aws login` in a terminal"],
  ["configure sso", "it is an interactive set-up wizard: the human must run it in a terminal"],
  ["configure sso-session", "it is an interactive set-up wizard: the human must run it in a terminal"],
  ["ssm start-session", "it opens an interactive shell session"],
  ["ecs execute-command", "it opens an interactive shell in a container"],
  ["ec2-instance-connect ssh", "it opens an interactive ssh session"],
  ["ec2-instance-connect open-tunnel", "it keeps a tunnel open"],
  ["emr ssh", "it opens an interactive ssh session"],
  ["emr socks", "it keeps a tunnel open"],
  ["logs start-live-tail", "it follows log events and never ends; read them once with `logs filter-log-events` or `logs tail` without --follow"],
  ["kinesis subscribe-to-shard", "it streams records until it times out"],
]);

// Operations that only read. `get-*` and the other prefixes are reads apart from SECRET_OPS above.
const READ_PREFIX = /^(describe|list|get|lookup|search|batch-get|head|simulate|preview)-/;
const READ_EXACT = new Set(["scan", "query", "select-object-content", "filter-log-events", "generate-credential-report", "generate-service-last-accessed-details", "generate-organizations-access-report", "validate-template", "estimate-template-cost", "decode-authorization-message", "get-caller-identity"]);
const READ_SERVICE_OP = new Set(["logs tail", "logs start-query", "logs stop-query", "s3 ls", "configure list", "configure list-profiles", "configure get"]);

/**
 * Does `aws <args>` change anything? Returns "read" or "change"; throws for what is never allowed.
 * `state` is the kit's own state folder: a copy from S3 into it is a read.
 */
export function classify(args, { state = stateDir() } = {}) {
  const a = args.map(String);
  if (!a.length) deny("no aws command");
  if (has(a, "--debug")) deny("--debug prints the signed request headers, with the session token");
  if (has(a, "--cli-auto-prompt")) deny("--cli-auto-prompt waits for a person to type");
  const { service: s, op, rest } = parseCommand(a);
  if (!s) return "read"; // aws --version
  if (s === "help" || op === "help" || rest.at(-1) === "help" || has(a, "--generate-cli-skeleton")) return "read";
  if (s === "login") deny(NEVER_ENDS.get("login"));
  if (!op) deny(`\`aws ${s}\` needs an operation`);
  const key = `${s} ${op}`;
  if (op === "wait") deny("`wait` polls until a resource reaches a state, which may never happen; describe it once instead");
  if (NEVER_ENDS.has(key)) deny(NEVER_ENDS.get(key));
  if (s === "logs" && op === "tail" && has(rest, "--follow", "-f")) deny("`logs tail --follow` never ends; leave out --follow to read once");
  if (SECRET_OPS.has(key)) deny(`${key}: ${SECRET_OPS.get(key)}, and answers go to a cloud model`);
  if (s === "ssm" && SSM_DECRYPT.has(op) && has(rest, "--with-decryption")) deny("--with-decryption prints SecureString values, which are secrets; leave it out to read names, types and versions");
  if (s === "configure") {
    if (op === "get") {
      const k = rest.find((x) => !x.startsWith("--")) ?? "";
      if (/secret|token|access_key/i.test(k)) deny("configure get of a key or token prints a credential");
      return "read";
    }
    return READ_SERVICE_OP.has(key) ? "read" : "change";
  }
  if (s === "s3") {
    if (op === "ls") return "read";
    if (op === "cp" || op === "sync") {
      const [src, dst] = s3Paths(rest);
      const fromS3 = /^s3:\/\//i.test(src ?? "");
      const toLocal = dst && !/^s3:\/\//i.test(dst);
      if (fromS3 && toLocal && (dst === "-" || inside(dst, state))) return "read";
      return "change";
    }
    return "change"; // mv, rm, mb, rb, website
  }
  if (s === "s3api" && (op === "get-object" || op === "get-object-torrent")) {
    const pos = s3Paths(rest);
    const out = pos.at(-1);
    return out === "/dev/stdout" || inside(out, state) ? "read" : "change";
  }
  if (READ_SERVICE_OP.has(key)) return "read";
  if (READ_EXACT.has(op) || READ_PREFIX.test(op)) return "read";
  return "change";
}

// ---- masking: what reaches the model never carries a credential ----

const MASKS = [
  // Access key ids: keep the last four, the way `aws configure list` does.
  [/\b(AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{12}([A-Z0-9]{4})\b/g, "$1***$2"],
  // Session tokens (STS and SSO role credentials start with these).
  [/\b(?:IQoJb3JpZ2lu|FwoGZXIvYXdz|FQoGZXIvYXdz|IQoJ)[A-Za-z0-9/+=]{40,}/g, "***"],
  // Presigned URL signatures and credentials.
  [/((?:X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential|Signature|x-amz-security-token)=)[^&\s"'<>]+/gi, "$1***"],
  // Headers.
  [/((?:Authorization|X-Amz-Security-Token|Cookie)\s*:\s*)[^\r\n"]+/gi, "$1***"],
  // Credentials-file and env style assignments.
  [/((?:aws_secret_access_key|aws_session_token|aws_security_token|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_SECURITY_TOKEN)\s*[=:]\s*)("?)[^\s"']+/g, "$1$2***"],
  [/(--access-token[= ])\S+/g, "$1***"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "-----BEGIN PRIVATE KEY----- *** -----"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]+:[^\s/@'"]*@/gi, "$1***@"],
];
// A 40-character secret access key: base64 alphabet, mixed case, bounded. A hex SHA-1 has no capitals.
const SECRET_KEY_SHAPE = /(?<![A-Za-z0-9/+=])(?=[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=]))(?=[^\s]*[A-Z])(?=[^\s]*[a-z])(?=[^\s]*[0-9/+])[A-Za-z0-9/+]{40}/g;

/** Mask credential shapes in text. `known` are exact values (env keys, the SSO token) to hide too. */
export function mask(s, known = []) {
  let t = String(s ?? "");
  for (const v of known) if (v && v.length >= 8) t = t.split(v).join("***");
  for (const [re, to] of MASKS) t = t.replace(re, to);
  return t.replace(SECRET_KEY_SHAPE, "***");
}

// JSON keys whose string values are credentials. Pagination tokens and ids, names and dates are kept.
const SECRET_JSON_KEY = /secret|password|passwd|sessiontoken|session_token|accesstoken|access_token|refreshtoken|privatekey|private_key|api_?key|credential/i;
const KEEP_JSON_KEY = /(arn|id|ids|name|names|type|status|enabled|count|date|time|expiration|expiry|policy|length|age|required|reset|rotation|configured|kms\w*|lastused\w*|nexttoken|token_?type)$/i;
/** Mask credential-looking values in parsed JSON, and Lambda/ECS environment values with secret-looking names. */
export function redact(x, known = []) {
  if (Array.isArray(x)) return x.map((v) => redact(v, known));
  if (x && typeof x === "object") {
    const o = {};
    // {"Name": "DB_PASSWORD", "Value": "..."} pairs (ECS, CodeBuild, Elastic Beanstalk)
    const pairSecret = typeof x.Name === "string" && "Value" in x && SECRET_JSON_KEY.test(x.Name.replace(/[_-]/g, ""));
    for (const [k, v] of Object.entries(x)) {
      if (typeof v === "string" && v && ((SECRET_JSON_KEY.test(k) && !KEEP_JSON_KEY.test(k)) || (pairSecret && k === "Value") || (/^(SecretAccessKey|SessionToken|Token|Password)$/.test(k)))) o[k] = "***";
      else if (k === "Variables" && v && typeof v === "object" && !Array.isArray(v)) {
        // Lambda environment: mask values whose name looks secret.
        o[k] = Object.fromEntries(Object.entries(v).map(([n, val]) => [n, SECRET_JSON_KEY.test(n.replace(/[_-]/g, "")) || /token|secret|pass|key/i.test(n) ? "***" : redact(val, known)]));
      } else o[k] = redact(v, known);
    }
    return o;
  }
  return typeof x === "string" ? mask(x, known) : x;
}

// ---- errors: say what a person has to do ----

export function hintFor(err, { ssoSession, profile } = {}) {
  const e = String(err ?? "");
  const login = ssoSession ? `aws sso login --sso-session ${ssoSession}` : profile ? `aws sso login --profile ${profile}` : "aws sso login";
  if (/Token has expired|SSO session .*(expired|invalid)|Error loading SSO Token|refresh failed|UnauthorizedException.*(Session token not found|invalid)/i.test(e)) return `the SSO token has expired: the human must run \`${login}\`; nothing here can sign in`;
  if (/InvalidClientTokenId|security token included in the request is invalid/i.test(e)) return "the credentials are not valid AWS keys (static AWS_* keys in the environment may belong to another S3-compatible service): set AWS_PROFILE for the kit, or check the `credentials` script";
  if (/ExpiredToken/i.test(e)) return "the session token has expired";
  if (/Unable to locate credentials|NoCredentialProviders/i.test(e)) return "no credentials: set AWS_PROFILE, or the human must sign in";
  if (/Could not connect to the endpoint URL/i.test(e)) return "the service has no endpoint in that region";
  if (/AccessDenied|UnauthorizedOperation|not authorized/i.test(e)) return "the identity is not allowed this call";
  if (/OptInRequired|SubscriptionRequiredException/i.test(e)) return "the account is not subscribed to this service or region";
  return null;
}

// ---- the program ----

const DROP_WITH_PROFILE = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_SECURITY_TOKEN", "AWS_CREDENTIAL_EXPIRATION", "AWS_PROFILE", "AWS_DEFAULT_PROFILE"];
const STATIC_KEYS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_SECURITY_TOKEN"];

function defaultExec(args, { env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile("aws", args, { timeout: timeoutMs, maxBuffer: 128 << 20, encoding: "utf8", env }, (err, stdout, stderr) => {
      if (err?.code === "ENOENT") resolve({ code: 127, out: "", err: "aws is not installed: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html" });
      else resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: stdout ?? "", err: stderr ?? "", ...(err?.killed ? { timedOut: true } : {}) });
    });
  });
}

/** A counting semaphore: at most n at once. */
function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

/** Parse an AWS shared config or credentials file into {section: {key: value}}. Values are kept only for non-secret keys. */
export function parseIni(text, { keepValues = true } = {}) {
  const out = {};
  let cur = null;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/^\s+|\s+$/g, "");
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      cur = sec[1].trim();
      out[cur] ??= {};
      continue;
    }
    const kv = line.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (kv && cur) {
      const k = kv[1].trim();
      out[cur][k] = keepValues && !/secret|token|password|credential_process/i.test(k) ? kv[2] : "(set)";
    }
  }
  return out;
}

// The kit's module source: make(ctx) returns the `aws` global.
export function make({ settings, push, act }) {
  return makeAws({ settings: settings ?? {}, push, act: !!act });
}

export function makeAws({ settings = {}, push = () => {}, act = false, executor = defaultExec, env: baseEnv = process.env, home = os.homedir(), now = () => Date.now(), concurrency = Math.max(4, Math.min(24, 2 * (os.availableParallelism?.() ?? 4))) } = {}) {
  const profile = settings.AWS_PROFILE || null;
  const defaultRegion = settings.AWS_DEFAULT_REGION || null;
  const state = stateDir(baseEnv);
  const known = new Set(STATIC_KEYS.map((k) => baseEnv[k]).filter(Boolean));
  const slot = limiter(concurrency);
  const presentStatic = STATIC_KEYS.filter((k) => baseEnv[k]);

  /** The child environment: no pager, no prompts; with a profile, the static keys are dropped. */
  const childEnv = ({ asIs = false } = {}) => {
    const e = { ...baseEnv, AWS_PAGER: "", PAGER: "cat", MANPAGER: "cat", AWS_CLI_AUTO_PROMPT: "off", NO_COLOR: "1" };
    if (!e.AWS_MAX_ATTEMPTS) e.AWS_MAX_ATTEMPTS = "4";
    if (!e.AWS_RETRY_MODE) e.AWS_RETRY_MODE = "adaptive";
    if (defaultRegion && !asIs) e.AWS_DEFAULT_REGION = defaultRegion;
    if (profile && !asIs) for (const k of DROP_WITH_PROFILE) delete e[k];
    return e;
  };
  const envNote = profile
    ? `calls run with --profile ${profile}${presentStatic.length ? `; ${presentStatic.join(", ")} ${presentStatic.length > 1 ? "are" : "is"} in the environment and dropped from each call, since static keys would otherwise win` : ""}`
    : presentStatic.length
      ? `no AWS_PROFILE is set for the kit, and ${presentStatic.join(", ")} ${presentStatic.length > 1 ? "are" : "is"} in the environment: the CLI uses those static keys before any profile`
      : "no AWS_PROFILE is set for the kit: the CLI uses its default chain (AWS_PROFILE in the environment, else the default profile)";

  /** The exact argument list for a call, or throw. */
  const plan = (args) => {
    const a = args.map(String);
    const kind = classify(a, { state });
    if (kind === "change" && !act) notInThisAsk(`aws ${mask(a.slice(0, 4).join(" ")).slice(0, 80)}`);
    const b = [...a];
    if (profile && !has(b, "--profile")) b.push("--profile", profile);
    return { args: b, change: kind === "change" };
  };

  const ssoSessionOf = () => {
    try {
      const cfg = parseIni(fs.readFileSync(baseEnv.AWS_CONFIG_FILE || path.join(home, ".aws", "config"), "utf8"));
      const p = cfg[profile && profile !== "default" ? `profile ${profile}` : "default"] ?? {};
      return p.sso_session ?? null;
    } catch {
      return null;
    }
  };

  const raw = async (a, { timeoutMs, asIs = false } = {}) => {
    const started = now();
    const r = await slot(() => executor(a, { env: childEnv({ asIs }), timeoutMs }));
    const ks = [...known];
    const res = { code: r.code, out: r.out, err: mask(r.err, ks).slice(0, 4000), ...(r.timedOut ? { timedOut: true } : {}) };
    if (r.code !== 0) {
      const hint = hintFor(r.err, { ssoSession: ssoSessionOf(), profile });
      if (hint) res.hint = hint;
    }
    push({ kind: "aws", detail: mask(`aws ${a.join(" ")}`, ks).slice(0, 200), ms: now() - started, code: res.code, size: (r.out ?? "").length });
    return res;
  };

  /** Any aws call, no shell. Never throws on a non-zero exit. */
  const run = async (...args) => {
    const { args: a } = plan(args);
    const r = await raw(a);
    let out = r.out;
    try {
      out = JSON.stringify(redact(JSON.parse(out), [...known]), null, 1);
    } catch {
      out = mask(out, [...known]);
    }
    return { ...r, out };
  };

  /** A call whose output is JSON (--output json added), parsed and redacted. Throws the CLI's error with a hint. */
  const json = async (...args) => {
    const opts = args.length && typeof args.at(-1) === "object" && !Array.isArray(args.at(-1)) ? args.pop() : {};
    const a0 = args.map(String);
    const { args: a } = plan([...a0, ...(has(a0, "--output") ? [] : ["--output", "json"])]);
    const r = await raw(a, opts);
    if (r.code !== 0) {
      const e = new Error(`aws ${a0.slice(0, 3).join(" ")}: ${(r.err || r.out).trim().slice(0, 500)}${r.hint ? ` (${r.hint})` : ""}${r.timedOut ? " (timed out)" : ""}`);
      e.hint = r.hint ?? null;
      e.code = r.code;
      throw e;
    }
    const t = r.out.trim();
    return t ? redact(JSON.parse(t), [...known]) : null;
  };

  // Results of slow reads, kept for this REPL session so a script that ran past a cell's time limit, or a second
  // question, picks up what already finished (and awaits what is still running) instead of starting it again.
  const memoMap = new Map();
  const memo = (key, fn, ttlMs = 600_000) => {
    const hit = memoMap.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.p;
    const p = Promise.resolve().then(fn);
    memoMap.set(key, { at: now(), p });
    p.catch(() => memoMap.delete(key));
    return p;
  };

  let accountP = null;
  const account = () =>
    (accountP ??= json("sts", "get-caller-identity").then((x) => ({ account: x.Account, arn: x.Arn })).catch((e) => {
      accountP = null;
      throw e;
    }));

  let regionsP = null;
  /** The regions to look in: AWS_REGIONS, else the account's enabled regions. */
  const regions = async ({ refresh = false } = {}) => {
    if (settings.AWS_REGIONS) return String(settings.AWS_REGIONS).split(/[\s,]+/).filter(Boolean);
    if (refresh) regionsP = null;
    regionsP ??= (async () => {
      try {
        const r = await json("account", "list-regions", "--region-opt-status-contains", "ENABLED", "ENABLED_BY_DEFAULT", "--region", "us-east-1");
        return r.Regions.map((x) => x.RegionName).sort();
      } catch {
        const r = await json("ec2", "describe-regions", "--region", defaultRegion || baseEnv.AWS_DEFAULT_REGION || baseEnv.AWS_REGION || "us-east-1");
        return r.Regions.map((x) => x.RegionName).sort();
      }
    })();
    try {
      return await regionsP;
    } catch (e) {
      regionsP = null;
      throw e;
    }
  };

  let homeP = null;
  /** The region a call without --region goes to: AWS_DEFAULT_REGION for the kit, AWS_REGION, AWS_DEFAULT_REGION, the profile's region, else us-east-1. */
  const homeRegion = async () =>
    defaultRegion ||
    baseEnv.AWS_REGION ||
    baseEnv.AWS_DEFAULT_REGION ||
    (homeP ??= run("configure", "get", "region").then((r) => (r.code === 0 && r.out.trim()) || "us-east-1", () => "us-east-1"));

  const regionList = (v) => (v == null ? null : Array.isArray(v) ? v : String(v).split(/[\s,]+/).filter(Boolean));

  /** Run fn(region) for each region, a few at a time. Never throws: each entry has value or error. */
  const perRegion = async (fn, o = {}) => {
    const rs = regionList(o.regions) ?? (await regions());
    return Promise.all(
      rs.map(async (region) => {
        try {
          return { region, value: await fn(region) };
        } catch (e) {
          return { region, error: String(e.message ?? e).slice(0, 300), hint: e.hint ?? null };
        }
      }),
    );
  };

  // ---- credentials: which source wins, and why ----

  const readIni = (file, o) => {
    try {
      return parseIni(fs.readFileSync(file, "utf8"), o);
    } catch {
      return {};
    }
  };

  const ssoCacheFile = (key) => path.join(home, ".aws", "sso", "cache", crypto.createHash("sha1").update(key).digest("hex") + ".json");
  const readSsoCache = (key) => {
    try {
      const d = JSON.parse(fs.readFileSync(ssoCacheFile(key), "utf8"));
      return d;
    } catch {
      return null;
    }
  };

  const configFiles = () => {
    const cfgPath = baseEnv.AWS_CONFIG_FILE || path.join(home, ".aws", "config");
    const credPath = baseEnv.AWS_SHARED_CREDENTIALS_FILE || path.join(home, ".aws", "credentials");
    return { cfgPath, credPath, cfg: readIni(cfgPath), cred: readIni(credPath, { keepValues: false }) };
  };

  /** The SSO session (or legacy start URL) behind a profile, with its token's expiry. Never the token. */
  const ssoFor = (name, files = configFiles()) => {
    const p = files.cfg[name === "default" ? "default" : `profile ${name}`] ?? files.cfg[name];
    if (!p) return null;
    let sessionName = p.sso_session ?? null;
    let startUrl = p.sso_start_url ?? null;
    let region = p.sso_region ?? null;
    if (sessionName) {
      const s = files.cfg[`sso-session ${sessionName}`] ?? {};
      startUrl = s.sso_start_url ?? startUrl;
      region = s.sso_region ?? region;
    }
    if (!sessionName && !startUrl) return null;
    const cache = readSsoCache(sessionName ?? startUrl);
    if (cache?.accessToken) known.add(cache.accessToken);
    if (cache?.refreshToken) known.add(cache.refreshToken);
    const t = now();
    const expiresAt = cache?.expiresAt ?? null;
    const expired = expiresAt ? Date.parse(expiresAt) <= t : null;
    const refreshable = !!(cache?.refreshToken && cache?.registrationExpiresAt && Date.parse(cache.registrationExpiresAt) > t);
    const login = sessionName ? `aws sso login --sso-session ${sessionName}` : `aws sso login --profile ${name}`;
    return {
      session: sessionName,
      startUrl,
      region,
      accountId: p.sso_account_id ?? null,
      role: p.sso_role_name ?? null,
      token: cache ? { expiresAt, expired, refreshable, registrationExpiresAt: cache.registrationExpiresAt ?? null } : null,
      ...(!cache ? { note: `no cached SSO token: the human must run \`${login}\`` } : expired && !refreshable ? { note: `the SSO token expired at ${expiresAt}: the human must run \`${login}\`` } : expired ? { note: `the access token expired at ${expiresAt}; the CLI will try to refresh it, and if that fails the human must run \`${login}\`` } : {}),
    };
  };

  const identity = async ({ asProfile = null, asIs = false }) => {
    const a = ["sts", "get-caller-identity", "--output", "json", ...(asProfile ? ["--profile", asProfile] : [])];
    const r = asIs ? await raw(a, { asIs: true, timeoutMs: 25_000 }) : await raw(a, { timeoutMs: 25_000 });
    if (r.code !== 0) return { error: r.err.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 300) ?? `exit ${r.code}`, hint: r.hint ?? null };
    try {
      const x = JSON.parse(r.out);
      return { account: x.Account, arn: x.Arn };
    } catch {
      return { error: "unreadable output" };
    }
  };

  /**
   * Which credentials a bare `aws` call uses here and why, and which the kit uses. Names of AWS_* variables only, never values.
   * all: also check every profile in the config (at most 12).
   */
  const credentials = async ({ all = false } = {}) => {
    const files = configFiles();
    const envNames = Object.keys(baseEnv).filter((k) => /^AWS_/.test(k)).sort();
    const envProfile = baseEnv.AWS_PROFILE || baseEnv.AWS_DEFAULT_PROFILE || null;
    const hasStatic = !!(baseEnv.AWS_ACCESS_KEY_ID && baseEnv.AWS_SECRET_ACCESS_KEY);
    const profiles = [...new Set([...Object.keys(files.cfg).filter((k) => k === "default" || k.startsWith("profile ")).map((k) => k.replace(/^profile /, "")), ...Object.keys(files.cred)])].sort();
    const describe = (name) => {
      const c = files.cfg[name === "default" ? "default" : `profile ${name}`] ?? {};
      const kind = c.sso_session || c.sso_start_url ? "sso" : c.role_arn ? "assume-role" : c.credential_process ? "credential_process" : files.cred[name]?.aws_access_key_id ? "static keys in the credentials file" : c.web_identity_token_file ? "web identity" : "unknown";
      return { name, kind, region: c.region ?? null, ...(c.source_profile ? { sourceProfile: c.source_profile } : {}) };
    };
    const bare = hasStatic
      ? { source: "environment keys", why: `AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are set, and the CLI's chain takes environment keys before ${envProfile ? `AWS_PROFILE=${envProfile}` : "any profile"}; only an explicit --profile skips them` }
      : envProfile
        ? { source: `profile ${envProfile}`, why: `${baseEnv.AWS_PROFILE ? "AWS_PROFILE" : "AWS_DEFAULT_PROFILE"} names it and no static keys are in the environment` }
        : profiles.includes("default")
          ? { source: "profile default", why: "no AWS_PROFILE and no static keys in the environment" }
          : { source: "container or instance role, if any", why: "no AWS_PROFILE, no static keys and no default profile" };
    const kit = profile
      ? { source: `profile ${profile}`, why: `AWS_PROFILE is set for the kit, so every call passes --profile ${profile}${presentStatic.length ? ` and drops ${presentStatic.join(", ")}` : ""}` }
      : { ...bare, why: `${bare.why} (the kit has no AWS_PROFILE of its own)` };

    const check = [...new Set([profile, envProfile, ...(all ? profiles.slice(0, 12) : [])].filter(Boolean))];
    const [asIs, ...byProfile] = await Promise.all([identity({ asIs: true }), ...check.map((p) => identity({ asProfile: p }))]);
    const ssoProfiles = check.map((p) => [p, ssoFor(p, files)]).filter(([, s]) => s);
    return {
      env: { names: envNames, staticKeys: STATIC_KEYS.filter((k) => baseEnv[k]), AWS_PROFILE: baseEnv.AWS_PROFILE ?? null, AWS_DEFAULT_PROFILE: baseEnv.AWS_DEFAULT_PROFILE ?? null, AWS_REGION: baseEnv.AWS_REGION ?? null, AWS_DEFAULT_REGION: baseEnv.AWS_DEFAULT_REGION ?? null },
      bareCall: { ...bare, identity: asIs },
      kit: { ...kit, profile, note: envNote, identity: profile ? byProfile[check.indexOf(profile)] : asIs },
      profiles: profiles.map(describe),
      identities: check.map((p, i) => ({ profile: p, ...byProfile[i] })),
      sso: Object.fromEntries(ssoProfiles),
      files: { config: files.cfgPath, credentials: files.credPath, credentialsProfiles: Object.keys(files.cred) },
    };
  };

  /** The accounts and roles the SSO login behind the kit's profile (or `of`) can reach. The token is read from the CLI's cache and never returned. */
  const ssoAccounts = async ({ of = profile ?? baseEnv.AWS_PROFILE ?? "default", roles = true, max = 60 } = {}) => {
    const s = ssoFor(of);
    if (!s) throw new Error(`profile ${of} does not use SSO`);
    const cache = readSsoCache(s.session ?? s.startUrl);
    if (!cache?.accessToken) throw new Error(s.note ?? "no cached SSO token");
    if (s.token?.expired) throw new Error(`the SSO token expired at ${s.token.expiresAt}: the human must run \`${s.session ? `aws sso login --sso-session ${s.session}` : `aws sso login --profile ${of}`}\``);
    known.add(cache.accessToken);
    const region = s.region ?? cache.region;
    const tok = ["--access-token", cache.accessToken, "--region", region, "--no-sign-request", "--output", "json"];
    const r = await raw(["sso", "list-accounts", ...tok]);
    if (r.code !== 0) throw new Error(`aws sso list-accounts: ${r.err.trim().slice(0, 300)}${r.hint ? ` (${r.hint})` : ""}`);
    const accounts = (JSON.parse(r.out).accountList ?? []).map((a) => ({ id: a.accountId, name: a.accountName, email: a.emailAddress ?? null }));
    if (roles) {
      await Promise.all(
        accounts.slice(0, max).map(async (a) => {
          const x = await raw(["sso", "list-account-roles", "--account-id", a.id, ...tok]);
          a.roles = x.code === 0 ? (JSON.parse(x.out).roleList ?? []).map((y) => y.roleName) : { error: x.err.trim().slice(0, 200) };
        }),
      );
    }
    return { session: s.session, startUrl: s.startUrl, region, expiresAt: s.token?.expiresAt ?? null, count: accounts.length, accounts, ...(accounts.length > max && roles ? { note: `roles listed for the first ${max} accounts` } : {}) };
  };

  // ---- CloudWatch ----

  /**
   * Sum, Maximum or Average of metrics over a window, in as few GetMetricData calls as the queries need (500 each).
   * queries: [{id?, namespace, metric, dimensions: {Name: Value}, stat = "Sum"}]. Returns the queries with {total, max, points, first, last}
   * (first and last: the earliest and latest period with a non-zero value; null when there was none).
   */
  const metrics = async (region, queries, { days = 30, period = 86400, end = new Date(now()) } = {}) => {
    if (!queries.length) return [];
    const start = new Date(end.getTime() - days * 86400_000);
    fs.mkdirSync(state, { recursive: true });
    const out = [];
    for (let i = 0; i < queries.length; i += 500) {
      const chunk = queries.slice(i, i + 500).map((q, j) => ({ ...q, id: `m${i + j}` }));
      const file = path.join(state, `mdq-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`);
      fs.writeFileSync(file, JSON.stringify(chunk.map((q) => ({ Id: q.id, ReturnData: true, MetricStat: { Metric: { Namespace: q.namespace, MetricName: q.metric, Dimensions: Object.entries(q.dimensions).map(([Name, Value]) => ({ Name, Value: String(Value) })) }, Period: period, Stat: q.stat ?? "Sum" } }))));
      try {
        const r = await json("cloudwatch", "get-metric-data", "--region", region, "--metric-data-queries", `file://${file}`, "--start-time", start.toISOString(), "--end-time", end.toISOString(), "--scan-by", "TimestampAscending");
        const byId = new Map();
        for (const m of r?.MetricDataResults ?? []) {
          const e = byId.get(m.Id) ?? { t: [], v: [] };
          e.t.push(...(m.Timestamps ?? []));
          e.v.push(...(m.Values ?? []));
          byId.set(m.Id, e);
        }
        for (const q of chunk) {
          const e = byId.get(q.id) ?? { t: [], v: [] };
          const pts = e.t.map((t, k) => [t, e.v[k]]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
          const nz = pts.filter(([, v]) => v > 0);
          out.push({ ...q, total: pts.reduce((s, [, v]) => s + v, 0), max: pts.length ? Math.max(...pts.map(([, v]) => v)) : null, points: pts.length, first: nz[0]?.[0] ?? null, last: nz.at(-1)?.[0] ?? null });
        }
      } finally {
        fs.rmSync(file, { force: true });
      }
    }
    return out.map(({ id, ...q }) => q);
  };

  // ---- CloudTrail ----

  /** lookup-events in one region (the last 90 days at most), parsed. attr: ResourceName, EventName, EventSource, Username, ResourceType, AccessKeyId, EventId. */
  // match: keep only events whose full record contains this text (for an EventSource or EventName lookup).
  const trail = async (region, { attr = "ResourceName", value, days = 90, start, end, max = 500, match } = {}) => {
    const s = start ? new Date(start) : new Date(now() - Math.min(days, 90) * 86400_000);
    const a = ["cloudtrail", "lookup-events", "--region", region, "--start-time", s.toISOString(), "--max-items", String(max)];
    if (end) a.push("--end-time", new Date(end).toISOString());
    if (value) a.push("--lookup-attributes", `AttributeKey=${attr},AttributeValue=${value}`);
    const r = await json(...a, { timeoutMs: 180_000 });
    const events = r?.Events ?? [];
    const out = events.filter((e) => !match || String(e.CloudTrailEvent ?? "").includes(match)).map((e) => parseTrailEvent(e, region));
    // What was covered: lookup-events returns newest first, so a capped scan reaches back only to its oldest event.
    const capped = events.length >= max;
    out.coverage = { scanned: events.length, capped, from: capped ? (events.at(-1)?.EventTime ?? null) : s.toISOString(), to: end ? new Date(end).toISOString() : new Date(now()).toISOString() };
    return out;
  };

  return {
    /** The profile every call uses (--profile), or null for the CLI's default chain. */
    profile,
    /** True when this ask may change things. */
    act,
    /** What the kit does with the environment's credentials, in one sentence. */
    envNote,
    /** The kit's own folder for downloads (CloudTrail log files): a copy from S3 into it is a read. */
    stateDir: state,
    memo,
    run,
    json,
    plan,
    account,
    homeRegion,
    regions,
    perRegion,
    credentials,
    ssoFor: (name) => ssoFor(name),
    ssoAccounts,
    metrics,
    trail,
  };
}

/** One CloudTrail event from lookup-events or a log file, reduced to who did what, when and how. */
export function parseTrailEvent(e, region = null) {
  let d = e;
  if (typeof e.CloudTrailEvent === "string") {
    try {
      d = JSON.parse(e.CloudTrailEvent);
    } catch {
      d = {};
    }
  }
  const u = d.userIdentity ?? {};
  const issuer = u.sessionContext?.sessionIssuer;
  return {
    time: e.EventTime ?? d.eventTime ?? null,
    event: e.EventName ?? d.eventName ?? null,
    source: e.EventSource ?? d.eventSource ?? null,
    region: d.awsRegion ?? region,
    user: e.Username ?? u.userName ?? (u.arn ? u.arn.split("/").at(-1) : null),
    arn: u.arn ?? null,
    type: u.type ?? null,
    role: issuer?.userName ?? null,
    via: d.userAgent ? String(d.userAgent).slice(0, 80) : null,
    error: d.errorCode ?? null,
    resources: (e.Resources ?? d.resources ?? []).map((r) => r.ResourceName ?? r.ARN ?? null).filter(Boolean).slice(0, 5),
  };
}
