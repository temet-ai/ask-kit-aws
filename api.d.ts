interface AwsResult { code: number; out: string; err: string; hint?: string; timedOut?: boolean }
interface Identity { account?: string; arn?: string; error?: string; hint?: string | null }
interface MetricQuery { namespace: string; metric: string; dimensions: Record<string, string>; stat?: "Sum" | "Average" | "Maximum" | "Minimum" | "SampleCount" | string }
interface TrailEvent { time: string; event: string; source: string; region: string; user: string | null; arn: string | null; type: string | null; role: string | null; via: string | null; error: string | null; resources: string[] }

declare const aws: {
  profile: string | null; // the profile every call uses (--profile), or null for the CLI's default chain
  act: boolean;           // true when this ask may change things
  envNote: string;        // what the kit does with credentials in the environment, in one sentence: quote it when identity matters
  stateDir: string;       // the kit's own folder: `s3 cp`/`s3 sync` from S3 into it, and `s3api get-object` into it, are reads

  // Any aws command, no shell: pass each argument separately. --profile is added when the kit has one. JSON output is redacted, text masked.
  // Reads: run("ec2", "describe-instances", "--region", "eu-west-1"), run("s3", "ls", "s3://example-bucket/"), run("logs", "tail", "/aws/lambda/fn", "--since", "1h").
  // Never throws on a non-zero exit; `hint` says what a failure means (expired SSO token: the human must run `aws sso login ...`).
  // It throws, before running anything, for:
  //  - a call that changes something (any operation that is not describe-/list-/get-/lookup-/search-/batch-get-/head-/simulate-, scan, query,
  //    filter-log-events, generate-credential-report, logs tail/start-query, s3 ls, or an S3 copy into stateDir) when aws.act is false;
  //  - what prints a credential: configure export-credentials, configure get of a key, sts assume-role*/get-session-token/get-federation-token,
  //    sso get-role-credentials, secretsmanager get-secret-value, ssm get-parameter(s) --with-decryption, ecr get-login-password,
  //    eks get-token, rds generate-db-auth-token, codeartifact get-authorization-token, kms decrypt, s3 presign, --debug;
  //  - what never ends or needs a person: any `wait`, logs tail --follow, logs start-live-tail, ssm start-session, ecs execute-command,
  //    sso login and configure sso (say the human must run them).
  // Key ids show as AKIA***ABCD; secret keys, session tokens and presigned URL signatures as ***.
  run(...args: string[]): Promise<AwsResult>;

  // As run, with --output json added, parsed. Throws the CLI's error with its hint. A last object argument sets { timeoutMs } (default 60000).
  // The CLI pages by itself; add "--max-items", "N" to stop early.
  json(...args: (string | { timeoutMs?: number })[]): Promise<any>;

  plan(args: string[]): { args: string[]; change: boolean }; // the exact argument list, after the act check, without running it

  account(): Promise<{ account: string; arn: string }>;       // sts get-caller-identity, cached
  homeRegion(): Promise<string>;                               // the region a call without --region goes to
  regions(o?: { refresh?: boolean }): Promise<string[]>;       // AWS_REGIONS, else the account's enabled regions
  // fn(region) for each region (default: regions()), concurrently with at most 16 aws processes at once (fewer on a small machine). Never throws.
  perRegion<T>(fn: (region: string) => Promise<T>, o?: { regions?: string[] | string }): Promise<{ region: string; value?: T; error?: string; hint?: string | null }[]>;

  // Which credentials a bare `aws` call uses here and why, and which the kit uses; env variable NAMES only; each profile's kind;
  // the SSO session behind a profile and its token expiry (registrationExpiresAt: when the CLI's client registration in ~/.aws/sso/cache ends); sts get-caller-identity for the bare call and per profile.
  credentials(o?: { all?: boolean }): Promise<{
    env: { names: string[]; staticKeys: string[]; AWS_PROFILE: string | null };
    bareCall: { source: string; why: string; identity: Identity };
    kit: { source: string; why: string; profile: string | null; note: string; identity: Identity };
    profiles: { name: string; kind: string; region: string | null }[];
    identities: ({ profile: string } & Identity)[];
    sso: Record<string, { session: string | null; startUrl: string; region: string; token: { expiresAt: string; expired: boolean; refreshable: boolean; registrationExpiresAt: string | null } | null; note?: string }>;
  }>;
  ssoFor(profile: string): { session: string | null; startUrl: string; region: string; token: any; note?: string } | null;
  // The accounts and roles an SSO login reaches (token read from the CLI's cache, never shown). Throws with the login line when it expired.
  ssoAccounts(o?: { of?: string; roles?: boolean; max?: number }): Promise<{ session: string | null; count: number; accounts: { id: string; name: string; roles?: string[] }[] }>;

  // CloudWatch GetMetricData in one call per 500 queries, one value per period (default 1 day) over `days` (default 30).
  // first/last: earliest and latest period with a non-zero value. Metrics such as SageMaker Invocations or ALB RequestCount are only
  // reported when there is traffic: no points means none. Others (CPUUtilization) are always reported: no points means no data.
  metrics(region: string, queries: MetricQuery[], o?: { days?: number; period?: number; end?: Date }): Promise<(MetricQuery & { total: number; max: number | null; points: number; first: string | null; last: string | null })[]>;

  // CloudTrail lookup-events in one region, 90 days at most. attr: ResourceName (default), EventName, EventSource, Username, ResourceType, AccessKeyId.
  // match: keep only events whose full record contains this text (use with EventSource for services that do not index the resource name).
  trail(region: string, o: { attr?: string; value?: string; days?: number; start?: string; end?: string; max?: number; match?: string }): Promise<TrailEvent[]>;
};
