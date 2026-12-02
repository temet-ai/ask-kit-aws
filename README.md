# ask-kit-aws

An [ask-kit](https://github.com/temet-ai/ask-kit) kit that lets your coding agent's `ask` tool
answer questions about an AWS account, and change it when asked. A cheap model runs the `aws` CLI
with your credentials, outside your agent's context, and answers with account ids, resource ids
and regions, CloudTrail events, CloudWatch metrics and Cost Explorer figures.

Questions it answers, which agents used to answer by hand with loops of `aws` calls over regions:

- Which identity and account is the CLI using here, and why that one?
- Which accounts and roles can my SSO login reach?
- What is running in this account, in every region?
- What did this account cost last month, by service, and each month this year?
- Which budgets are set, and how close is each to its limit?
- Who created this resource, and when?
- Is this SageMaker endpoint still being called?
- Which resources look abandoned, and what does each cost a month?
- What does a service cost in a region ("Macie per GB in eu-west-2", "a NAT gateway hour in eu-west-2")? This one needs no account: it reads the public Price List.

## Install

You need [ask-kit](https://github.com/temet-ai/ask-kit#set-it-up) and the
[AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html),
signed in to the account you want to ask about (`aws sso login`, or keys in a profile).

Paste this into your agent:

```
Read ~/.config/ask-kit/AGENTS.md, then add this kit: github.com/temet-ai/ask-kit-aws
```

Or run it yourself:

```sh
ask-kit kit install temet-ai/ask-kit-aws        # shows what it reads, changes and runs
ask-kit kit install temet-ai/ask-kit-aws --yes  # installs and enables it
```

Restart your agents so `ask` lists `aws`.

## Settings

| Setting | Default | What it is |
|---|---|---|
| `AWS_PROFILE` | the CLI's own chain | The profile every call uses. The kit passes `--profile` and drops `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` from each call, because static keys in the environment beat `AWS_PROFILE` otherwise. |
| `AWS_REGIONS` | the account's enabled regions | The regions that "every region" means, comma-separated. |
| `AWS_DEFAULT_REGION` | the profile's region | The region for calls that name none. |

Set them in the environment or in ask-kit's config as `domains.aws.settings.<KEY>`.

## Scripts

Each script runs with no model too: `ask-kit run aws inventory kinds=nat-gateway`, or
`ask(do: "aws.inventory")` from an agent.

| Script | What it returns |
|---|---|
| `credentials` | The names (never values) of `AWS_*` variables, which credential source a bare `aws` call uses and why, the profile the kit uses, each profile's kind, the SSO session and its token expiry, and `sts get-caller-identity` for each. With `reach: true`, the accounts and roles the SSO login reaches. |
| `inventory` | Counts by kind and region, then rows, for EC2, EBS volumes and snapshots, Elastic IPs, NAT gateways, VPCs, load balancers, EKS, ECS, RDS, SageMaker, OpenSearch, CloudFormation, Lambda, Bedrock provisioned throughput and S3 buckets, in all regions at once. |
| `cost` | Cost Explorer by month, grouped by service, region, account or usage type, optionally for one service; and budgets with their limit, actual and forecast spend and alert thresholds. |
| `price` | What a service costs in a region at on-demand list price, from the public Price List bulk files (no credentials): each price dimension whose usagetype, operation, attributes or description contain every word in `match`, with its usagetype, description, unit, USD per unit, the offer's `publicationDate` and the exact URL. `service` is a service code or a name ("nat gateway", "macie"). Files are streamed into the state folder (`pricelist/`) and reused for a day. `ask-kit run aws price service=macie region=eu-west-2 match=GB` |
| `who-created` | The create event and later changes for a resource from CloudTrail `lookup-events` (90 days), by name, ARN, event name or event source; with `deep: true`, from the trail's log files in S3. It says how far back each lookup reached. |
| `endpoint-usage` | A SageMaker endpoint's invocations and errors per day over a window you set, for each production variant and inference component, plus any dimension set CloudWatch lists, with what it checked. |
| `abandoned` | Every running cost driver with its activity signal (metric, statistic and window, or the state that makes it idle), a monthly on-demand estimate with its basis, owner-like tags, and the creator of the costliest ones from CloudTrail. |

## What it can change

An ask may change things only when the calling agent passes `act: true`, or its request opens
with what to do ("stop the instance ...", "delete ..."); text the investigator reads along the way
never turns it on. Your agent decides that, not you, so give the kit read-only credentials (a
`ReadOnlyAccess` profile in `AWS_PROFILE`) if it should never change the account. With `act`, the
kit runs any `aws` operation your credentials allow:
create, delete, stop, start, terminate, tag, modify, copy to or from S3. A question never changes
anything. `aws.mjs` sorts every call into a read or a change by its operation: `describe-*`,
`list-*`, `get-*`, `lookup-*`, `search-*`, `batch-get-*`, `head-*`, `simulate-*`, `scan`,
`query`, `filter-log-events`, `logs tail`, `s3 ls`, a copy from S3 into the kit's own state
folder, and a few other read operations (`preview-*`, `validate-template`, `logs start-query`,
`configure list`) are reads. Everything else is refused unless the caller asked for a change (`act`).

These are refused even when the caller asked for a change:

- Calls whose output is a credential: `configure export-credentials`, `configure get` of a key,
  `sts assume-role`, `get-session-token` and `get-federation-token`, `sso get-role-credentials`,
  `secretsmanager get-secret-value`, `ssm get-parameter --with-decryption`,
  `ecr get-login-password`, `eks get-token`, `rds generate-db-auth-token`,
  `codeartifact get-authorization-token`, `kms decrypt`, `s3 presign` and `--debug`.
- Calls that never end or need a person: any `wait`, `logs tail --follow`, `logs start-live-tail`,
  `ssm start-session`, `ecs execute-command`, `sso login` and `configure sso`. For a sign-in, the
  answer gives the command for you to run.

Everything else the CLI returns (resource names, tags, CloudTrail events, metric values) is read
by the investigator model that ask-kit is set up with. Access key ids show as `AKIA***ABCD`. Secret keys, session tokens, presigned URL signatures and
secret-named environment values in Lambda and ECS JSON are replaced with `***`.

## Costs

Cost Explorer charges USD 0.01 per request. The `cost` script makes one request per page of
results (one for a year of monthly totals by service) and none with `spend: false`. The
`abandoned` script prices resources from the Price List API, which is free, and makes no Cost
Explorer request. CloudWatch `GetMetricData` is charged per thousand metrics read.

## How well it works

The scripts were run against a shared sandbox account with 17 enabled regions, on a busy
machine where each `aws` call took one to two seconds. A full `inventory` (about 400 calls) took
about 50 seconds. `inventory` and `abandoned` return after 40 and 25 seconds of listing with what
has finished and name the rest as pending; a second run in the same session reuses the finished
calls and returns the rest. ask-kit cuts an investigator's code cell off at 60 seconds. The read and change rules, the
refusals, the masking and each script's parsing are tested offline (`npm test`). The model
questions in `bench/questions.json` have no fixed answers, since every account differs; their
patterns check the shape of an answer. Four of the eight were asked once on a DeepSeek V4.1 Flash
investigator: identity, who launched the newest instance and whether any SageMaker endpoint is
still called were answered with account ids, the CloudTrail event and principal, and the metrics
and windows checked. The abandoned-resources question ran out of time, because `abandoned` then
took about 60 seconds; the deadline and reuse described above came from that run, and the
question has not been asked again since. `ask-kit kit test aws` runs all eight.

[RECIPE.md](RECIPE.md) says what it reads and runs, and how to rebuild it.

MIT licence.
