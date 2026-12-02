# Recipe: aws kit

## What it answers

One AWS account, through the `aws` CLI v2: which identity the CLI uses and why, which accounts
and roles an SSO login reaches, what runs in every region, what it cost by month and service,
budgets, who created a resource (CloudTrail), whether a SageMaker endpoint is still called
(CloudWatch), and which resources look abandoned with a monthly estimate for each. It changes
the account when asked.

## What it needs

- `aws` (CLI v2) on PATH, signed in. Every call runs with those credentials' rights.
- Optional settings: `AWS_PROFILE`, `AWS_REGIONS`, `AWS_DEFAULT_REGION`.
- No keys of its own and no build step. `price` needs only HTTPS to pricing.us-east-1.amazonaws.com, no AWS credentials.

## What it reads and runs

- Runs `aws` through `aws.mjs` with no shell, a timeout on every call and at most 24 `aws`
  processes at once (two per CPU, between 4 and 24). With `AWS_PROFILE` set it adds `--profile` and removes the static key variables from
  the child environment. It sets `AWS_PAGER=""` and turns off auto-prompt.
- Reads `~/.aws/config`, the section names and key names of `~/.aws/credentials` (no values), and
  the SSO token cache in `~/.aws/sso/cache` for the token's expiry. `ssoAccounts` passes the
  cached token to `sso list-accounts` and `list-account-roles` and masks it everywhere.
- Writes only to its state folder (`$ASK_KIT_AWS_STATE`, else `~/.local/state/ask-kit-aws`):
  CloudWatch query files, deleted after each call, and CloudTrail log files copied from S3.
- Classifies each call by service and operation. Reads: `describe-`, `list-`, `get-`, `lookup-`,
  `search-`, `batch-get-`, `head-`, `simulate-`, `preview-` prefixes, `scan`, `query`,
  `select-object-content`, `filter-log-events`, `generate-credential-report`,
  `generate-service-last-accessed-details`, `validate-template`, `logs tail` and `start-query`,
  `s3 ls`, `configure list|list-profiles|get`, and `s3 cp|sync` or `s3api get-object` from S3
  into the state folder. Everything else needs `act`. `acts` in `ask-kit.toml` is prose because
  the host matches a command phrase anywhere in a call's arguments, and `s3 sync` is a read or a
  change depending on its destination.
- Refuses credential output (assume-role and the other STS token calls, `export-credentials`,
  `get-secret-value`, SSM decryption, registry and cluster tokens, `kms decrypt`, `s3 presign`,
  `--debug`) and calls that never end or need a person (`wait`, `--follow`, live tail, sessions,
  `sso login`, `configure sso`, `--cli-auto-prompt`).
- Masks key ids, 40-character secret keys, session tokens, presigned URL signatures, auth
  headers, private keys, and secret-named JSON fields and environment values.

## Rebuild it from an empty folder

Write `ask-kit.toml` with one `module` source named `aws`, the three settings, `reads` listing
the read commands agents type by hand (`aws ec2 describe-instances`, `aws ce get-cost-and-usage`,
`aws cloudtrail lookup-events`, ...), and narrow `patterns` with a negative lookahead for code,
Terraform and documentation questions.

The module exports `make({settings, push, act})` returning `run(...args)`, `json(...args)`,
`plan(args)`, `account()`, `homeRegion()`, `regions()` (`AWS_REGIONS`, else
`account list-regions` for enabled regions, else `ec2 describe-regions`), `perRegion(fn)`,
`credentials({all})`, `ssoFor(profile)`, `ssoAccounts()`, `metrics(region, queries, {days,
period})` (GetMetricData from a query file, 500 queries a call, totals and first and last
non-zero days) and `trail(region, {attr, value, days, max, match})` (lookup-events with a
`coverage` note when a scan hit its cap). `memo(key, fn)` keeps slow reads for 10 minutes in the session. The executor, environment, home
folder and clock are injectable for tests.

`lib/inventory.mjs` holds one collector per kind of resource (a CLI call, a row mapper and
optional follow-up calls). `collect` memoises each kind-and-region call and, given `waitMs`,
returns what finished and lists the rest as `pending`, so a script ends inside ask-kit's
60-second cell limit and a second run picks up the rest. `lib/pricing.mjs` prices a row from the Price List API (EC2, EBS, NAT
gateway, RDS, SageMaker hosting and notebooks, OpenSearch) or from fixed us-east-1 list prices
(Elastic IP, EKS control plane, load balancers, OpenSearch Serverless OCUs, snapshots).

Scripts: `price` (the public Price List: offer index, region index, region file; `lib/pricelist.mjs` streams the file to `<state>/pricelist/` with a one-day cache and scans it with a small JSON tokenizer that parses one product or one on-demand term at a time, so a 300 MB EC2 file stays in a few MB; a service name resolves through the offer index and a few aliases; every word in `match` must appear in the product's attributes or the price dimension's description or unit), `credentials`, `inventory`, `cost` (one Cost Explorer request per page; budgets with
their notifications), `who-created` (ResourceName, the ARN's last part, `eventName` and
`eventSource` scans matched on the record, and `deep` reading of the trail's S3 log files for up
to 31 days), `endpoint-usage` (variants from `describe-endpoint`, inference components,
`list-metrics` sets; Invocations and 4XX and 5XX errors per day), `abandoned` (cost drivers,
CloudWatch signals in one batch per region, OpenSearch Serverless OCUs measured per region and
shared between collections, prices, owner tags, creators of the costliest candidates).

Tests: `test/aws.test.mjs` (classifier, refusals, masking, environment, credentials and SSO over
a made-up home folder), `test/scripts.test.mjs` (each script over a made-up account),
`test/price.test.mjs` (the Price List lookup over fixture files in `test/fixtures` and a fake fetch), `test/routing.test.mjs` (the patterns against every other kit's bench).

## Bench

`bench/questions.json`: the eight questions above put as "this account", with patterns that
check the shape of an answer, and three script runs.
