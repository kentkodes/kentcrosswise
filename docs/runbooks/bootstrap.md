# Runbook: bootstrap AWS, prod and a manual preview (owner)

For the owner. Covers the live steps of P1-10, P1-11, P1-12 and P1-13 (DESIGN §7). Account setup that comes before this (AWS hardening, Neon projects, Google client, GitHub repo: P1-00) is in [../SETUP.md](../SETUP.md), sourced from [../research/infra.md](../research/infra.md) and [../research/apis.md](../research/apis.md).

Commands are PowerShell, run from the repo root unless a step says `cd`. Use the selected owner administration identity: a named IAM user with MFA while Free Tier credits remain, then IAM Identity Center. The named IAM user and MFA are verified ([HANDOFF.md](../HANDOFF.md)); still confirm the current identity (`aws sts get-caller-identity`) before using an owner-approved profile.

**Never paste a secret value into a command line, a file or chat.** Values go into the Parameter Store console (SecureString JSON, D26). Where a command needs a value, it is read with `Read-Host -MaskInput` into an environment variable of the current shell only.

## 0. Before you start

- Tools: Terraform >= 1.11 (`terraform version`), AWS CLI v2, Node 24, pnpm 12, `gh` logged in.
- `pnpm install`
- Log in and remember the account id:

```powershell
$env:AWS_PROFILE = "kc-admin"
$acct = aws sts get-caller-identity --query Account --output text
$bucket = "kentcrosswise-tfstate-$acct"
```

**Future SSO migration:** after Free Tier credits are exhausted, configure IAM Identity Center and the owner-approved CLI profile. The previous machine-specific SSO session workaround is historical and does not establish a current configured identity.

**Domain or not (D22).** Everything below works without a domain: prod and previews get `https://<id>.cloudfront.net` URLs. Add `-var "domain_name=kentcrosswise.com"` to the bootstrap, prod and preview commands only once the Route 53 hosted zone for the domain exists (it is looked up, never created by Terraform). You can add it later: re-run step 1 (certificate), then step 6 (aliases and DNS).

## 1. Apply `infra/bootstrap` (local state)

Creates: state bucket `kentcrosswise-tfstate-<account>` (versioned, encrypted, public access blocked), the GitHub OIDC provider, roles `kcw-gh-ci`, `kcw-gh-plan`, `kcw-gh-deploy` and four `kcw-gh-agent-{developer,qa,scraper,docs}` roles, `kcw-gh-agent-model` (the non-QA work jobs' DeepSeek key only), the policy `kcw-preview-boundary`, no secret containers (the fixed SSM parameters of DESIGN §6 are created by the owner in Parameter Store; Secrets Manager is removed, D26 phase 2), and (with a domain) the ACM certificate for `domain`, `*.domain`, `*.preview.domain`.

```powershell
cd infra/bootstrap
terraform init
terraform plan -var "aws_account_id=$acct" -out bootstrap.tfplan
terraform apply bootstrap.tfplan
terraform output
```

The plan refuses to run if `AWS_PROFILE` points at another account. With a domain, the apply waits for DNS validation of the certificate (usually a few minutes).

## 2. Move the bootstrap state into S3

```powershell
Copy-Item backend.tf.example backend.tf
terraform init -migrate-state -backend-config="bucket=$bucket"
# answer "yes" to copy the state
terraform state list                       # still lists everything, now read from S3
aws s3 ls "s3://$bucket/"                  # shows bootstrap.tfstate
Remove-Item terraform.tfstate, terraform.tfstate.backup, bootstrap.tfplan
cd ../..
git add infra/bootstrap/backend.tf
git commit -m "infra/bootstrap: S3 backend after migration"
```

From now on, bootstrap commands need `terraform init -backend-config="bucket=$bucket"` in a fresh checkout.

## 3. Repo variables and the `prod` environment

```powershell
$vars = terraform -chdir=infra/bootstrap output -json repo_variables | ConvertFrom-Json
$vars.PSObject.Properties | ForEach-Object { gh variable set $_.Name --body $_.Value --repo kentkodes/kentcrosswise }
gh variable set NEON_CI_PROJECT_ID --body "<kentcrosswise-ci project id>" --repo kentkodes/kentcrosswise
gh api -X PUT repos/kentkodes/kentcrosswise/environments/prod
```

This sets `AWS_ACCOUNT_ID`, `AWS_ROLE_CI_ARN`, `AWS_ROLE_PLAN_ARN`, `AWS_ROLE_DEPLOY_ARN`, the four `AWS_ROLE_AGENT_<ROLE>_ARN` variables, `AWS_ROLE_AGENT_MODEL_ARN`, `TF_STATE_BUCKET` and `NEON_CI_PROJECT_ID` (all non-secret IDs). The Neon project id is on the project's Settings page.

**Model key for the work jobs (owner, after step 1).** The `/kcw/agent/deepseek` parameter is created manually by the account owner in the Parameter Store console and is not managed by Terraform.

1. Parameter Store console: create `/kcw/agent/deepseek` (SecureString, Standard, default key) with the JSON value `{"deepseek_api_key": "<key>"}`. Paste the value only into the console.
2. GitHub: create environment `agent-model` and set *Deployment branches* to *Selected branches* with `main` only (no tags, no other branches). The non-QA work jobs' AWS trust is the environment subject, not a branch, so this rule is what stops other branches from reading the key.

## 4. Check the roles live (P1-10)

The current expected subjects are:

| Role | Expected immutable subject suffix |
|---|---|
| kcw-gh-plan | environment:prod-plan (AR1 slice 3; pull_request removed 2026-11-17) |
| kcw-gh-ci | environment:preview-gc (no pull_request since the AR1 slice 2 cutover) |
| kcw-gh-deploy | environment:prod |
| kcw-gh-agent-<role> | environment:agent-publish-<role> |
| kcw-gh-agent-model | environment:agent-model (Developer, Scraper-builder and Docs-keeper work jobs) |

Prefix: `repo:kentkodes@107236483/kentcrosswise@1430035147:`. All AWS roles require the sts.amazonaws.com audience. Publisher environments restrict deployments to exactly main; the Developer, Scraper-builder and Docs-keeper work jobs trust only environment `agent-model` (role `kcw-gh-agent-model`); QA work and review use Anthropic federation and no AWS role. The legacy shared main-ref agent role is retired. The four role/environment/variable mappings and required negative probes are in [the security cutover runbook](agent-security-cutover.md).

P1 PR/prod subjects and wrong-role denial were verified on 2026-10-22; the isolated publisher roles and environment denials were verified on 2026-10-23. Refresh evidence if relevant policy changes. The retained oidc-debug.yml reflects the retired shared-role design and needs source repair before reuse; do not install it as a current diagnostic.

## 5. Fill the secrets needed now

Fixed secrets live in SSM Parameter Store SecureStrings (D26): the parameter `/kcw/...` holds the JSON object that older steps below call the secret's key/value list. Wherever an older step below says secret container, Secrets Manager console or *Key/value*, use Parameter Store instead: create or edit the parameter with the same name (leading slash), type **SecureString**, tier **Standard**, KMS key `alias/aws/ssm`, value one JSON object such as `{"db_url": "..."}` (to add a key, edit the whole JSON value). Phase 2 removed the Secrets Manager containers: the next bootstrap apply destroys the 17 (recoverable for 30 days) and denies the deploy role writes to these parameters, so the owner edits values only in the Parameter Store console.

Parameter Store console → the parameter → *Edit* (SecureString; the value is one JSON object holding the keys below). Phase 1 needs:

| Secret                   | Keys to fill now                           | Where the value comes from                                                                                                                                    |
| ------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/kcw/prod/web`           | `auth_secret`                              | a random string of at least 32 characters (below)                                                                                                             |
|                          | `owner_email`                              | the Google account allowed to sign in                                                                                                                         |
|                          | `google_client_id`, `google_client_secret` | Google Auth Platform → Clients; see the current account state in [SETUP.md](../SETUP.md)                                                                      |
| `/kcw/prod/origin-verify` | `origin_verify`                            | a long random value (below). CloudFront sends it to the server Lambda, which refuses requests without it (D25). Fill it before step 6, or the prod plan fails |
| `/kcw/ci`                 | `neon_api_key`                             | Neon → Settings → API keys, project-scoped to `kentcrosswise-ci` if offered                                                                                   |
| `/kcw/ci/e2e-login`       | `e2e_login`                                | a random string of at least 16 characters (below); the preview login token                                                                                    |

This is the foundation provisioning procedure, not a current empty-secret checklist. Production DB, model and App configuration has since been supplied; preserve existing values. VAPID and pipeline readiness remains feature-specific.

A random value (48 characters), generated locally and copied straight to the clipboard (not printed). Use a fresh one each for `auth_secret`, `origin_verify` and `e2e_login`:

```powershell
node -e "process.stdout.write(require('node:crypto').randomBytes(36).toString('base64url'))" | Set-Clipboard
```

Google client: add the prod redirect URI after step 6, `https://<prod host>/api/auth/callback/google`. Google may refuse a `*.cloudfront.net` redirect URI because it is not an authorized domain you own (**verify**); if it does, Google sign-in waits for the domain, and everything else still works.

## 6. Apply `infra/prod` (P1-11)

Build the prod bundle first (Terraform zips and uploads it):

```powershell
Remove-Item Env:KCW_ENV -ErrorAction SilentlyContinue
pnpm build-web                 # prod build + output contract check + preview-provider check
cd infra/prod
terraform init -backend-config="bucket=$bucket"
terraform plan -out prod.tfplan            # add -var "domain_name=kentcrosswise.com" when the zone exists
terraform apply prod.tfplan
terraform output url
cd ../..
```

The plan refuses a build made with `KCW_ENV=preview` (it checks `apps/web/.open-next/kcw-build.json`), and the preview stack refuses a prod build. The first CloudFront deployment takes several minutes. Then check:

- `<url>/` shows the public home and `<url>/demo` the demo.
- `<url>/hub` redirects to `/api/auth/signin`, and "Sign in with Google" works with the owner account (a `POST` through CloudFront; D25 replaced OAC on the server origin for this).
- The server Function URL called directly (`terraform state show module.web.aws_lambda_function_url.server` shows it) answers `403 Forbidden`.
- To rotate `origin_verify`: change the secret, then re-run this step. Until the apply finishes, the site answers 403.
- Another Google account is refused.

## 7. Manual preview `pr-0` (P1-12, P1-13)

**Neon branch.** Create it by hand (the `neon-preview-smoke` workflow used for the P1-12 check was removed once `ci.yml` covered it): Neon console → project `kentcrosswise-ci` → Branches → *New branch* `preview/pr-0` from `base` → copy the **pooled** connection string. If `base` has no schema yet:

```powershell
$env:DATABASE_URL = Read-Host -MaskInput "pooled URL of preview/pr-0"
pnpm migrate
pnpm seed
Remove-Item Env:DATABASE_URL
```

**Build and apply** (preview build: contains the preview login, reads `/kcw/ci/e2e-login`):

```powershell
$env:KCW_ENV = "preview"; pnpm build-web; Remove-Item Env:KCW_ENV
cd infra/preview
terraform init -reconfigure -backend-config="bucket=$bucket" -backend-config="key=preview/pr-0.tfstate"
$env:TF_VAR_database_url = Read-Host -MaskInput "pooled URL of preview/pr-0"
terraform apply -var pr_number=0           # add -var "domain_name=kentcrosswise.com" if used in step 6
terraform output url
cd ../..
```

The URL is never written to state (write-only SSM value). **Test**:

```powershell
$env:BASE_URL = "<preview url>"
$env:KCW_E2E_LOGIN = Read-Host -MaskInput "e2e_login from /kcw/ci/e2e-login"
pnpm --filter web e2e
Remove-Item Env:BASE_URL, Env:KCW_E2E_LOGIN
```

All 5 tests must pass (public home, demo, owner redirect, wrong token refused, preview login).

**Tear down and check:**

```powershell
cd infra/preview
terraform destroy -var pr_number=0         # same -var flags as the apply; TF_VAR_database_url still set
Remove-Item Env:TF_VAR_database_url
cd ../..
aws s3 rm "s3://$bucket/preview/pr-0.tfstate"
# Neon console: delete branch preview/pr-0 (or let it expire)
$env:NEON_API_KEY = Read-Host -MaskInput "neon_api_key from /kcw/ci"
pnpm check-preview-clean --pr 0 --bucket $bucket --neon-project "<kentcrosswise-ci project id>"
Remove-Item Env:NEON_API_KEY
```

`check-preview-clean` must print `pr-0 is clean`. Tagged resources can show up in the tagging API for a few minutes after deletion; wait and re-run before reporting a leak.

These manual steps use your admin profile. The `kcw-gh-ci` role's preview permissions are exercised for real in P1-15 (`ci.yml`).

## 8. CI, deploy and preview GC go-live (P1-15, P1-16)

Workflows: `ci.yml` (every PR), `deploy.yml` (push to main, environment `prod`), `preview-gc.yml` (PR closed; nightly and manual sweep in environment `preview-gc`). Optional repo variable `KCW_DOMAIN_NAME` (empty = CloudFront URLs, D22).

1. Re-apply bootstrap: `kcw-gh-ci` now also trusts `...:environment:preview-gc`, and the plan role may decrypt through SSM (needed to read `/kcw/prod/origin-verify` for the prod plan):

   ```powershell
   cd infra/bootstrap
   terraform init -backend-config="bucket=$bucket"
   terraform plan -var "aws_account_id=$acct" -out bootstrap.tfplan   # inspect the current expected plan; historical change counts are not a present allowlist
   terraform apply bootstrap.tfplan
   Remove-Item bootstrap.tfplan
   cd ../..
   ```

2. Let only `main` deploy to the `prod` and `preview-gc` environments (the first is created already; the second is created on first use, or now):

   ```powershell
   foreach ($envName in "prod", "preview-gc") {
     gh api -X PUT "repos/kentkodes/kentcrosswise/environments/$envName" -F "deployment_branch_policy[protected_branches]=false" -F "deployment_branch_policy[custom_branch_policies]=true"
     gh api -X POST "repos/kentkodes/kentcrosswise/environments/$envName/deployment-branch-policies" -f name=main -f type=branch
   }
   ```

3. Merge a reviewed PR through the current ruleset. `deploy.yml` runs strict production migration using /kcw/prod/migrator, builds, applies and smoke-checks public/owner routes. A missing or invalid migrator configuration fails deployment.
4. Open a throwaway PR from a branch of this repo. `ci.yml` must be green, including `ci/required`; the `preview` job's last step prints `pr-<n> is clean`, and the `preview-trusted` run's `prod-plan` shows the plan in its step summary (a trivial PR shows no infrastructure changes).
5. Close the PR. `preview-gc (closed PR)` runs and reports no leftovers.
6. `gh workflow run preview-gc.yml --ref main` (dry run by default) reports leftovers without changing anything.

**Before Phase 2:** the `main` ruleset is applied from [github-apps.md](github-apps.md) §1 (interim profile at the time; the final profile is now verified there). From then on every change to `main` goes through a pull request: direct pushes, including this runbook's `git commit` on main, are refused.

## Established foundation evidence

The original foundation runs verified public home/demo responses, owner Google sign-in through CloudFront, direct server URL rejection, synthetic previews with Playwright, teardown/clean checks, prod-plan summaries and preview garbage collection. Subsequent source and deployment records are in [HANDOFF.md](../HANDOFF.md). The historical homepage cache gap remains open until normal-URL content is rechecked; HTTP status alone is insufficient.

## Known risks to watch on first apply

- **Origin header (D25).** The server Function URL is public; only the `x-kcw-origin` check keeps direct calls out. The value is in the CloudFront config and in Terraform state, which the PR plan role can read.
- `lambda:InvokeFunction` with `invoked_via_function_url` is granted next to `lambda:InvokeFunctionUrl` (to CloudFront for the image URL, to everyone for the public server URL); if the apply rejects it, report it.
- `kcw-gh-ci` limits CloudFront distribution changes by the tag `kcw:env=preview` (`aws:RequestTag` / `aws:ResourceTag`); confirmed for create, update and delete by the P1-15 run (2026-10-22).

## AR1 slice 1 cutover (authority and secret split)

Owner steps, in order. Nothing here is run by an agent.

1. **Review the plan.** From this branch: `terraform -chdir=infra/bootstrap plan`. Expect: new secret containers `/kcw/ci/e2e-login` and `/kcw/prod/router`; changed descriptions of `/kcw/ci`; the preview boundary policy and the `kcw-gh-ci` policy updated in place; two OACs (`kcw-preview-s3`, `kcw-preview-lambda`), two cache policies (`kcw-preview-server`, `kcw-preview-image`) and two SSM String parameters under `/kcw/shared/preview-cloudfront/` created. Nothing destroyed or replaced.
2. **Apply bootstrap.** `terraform -chdir=infra/bootstrap apply` (owner credentials).
3. **Fill the new secrets** in the console (Key/value view): `/kcw/ci/e2e-login` key `e2e_login` = the current `e2e_login` value of `/kcw/ci`; `/kcw/prod/router` key `deepseek_api_key` = the current DeepSeek key (from `/kcw/prod/models`).
4. **Merge the PR.** The deploy applies prod. Its plan must show only the web server's environment (`KCW_MODELS_SECRET`) and read-policy change to `/kcw/prod/router`, plus the four `moved` CloudFront addresses (OACs and cache policies now indexed `[0]`). No CloudFront distribution, OAC or cache policy replaced or destroyed.
5. **Optional, later:** remove `e2e_login` from `/kcw/ci` and `deepseek_api_key` from `/kcw/prod/models` once nothing reads them (the essay-ingest categorize step still reads `deepseek_api_key` from `/kcw/prod/models`, so keep it while that step is in use).

Order matters: bootstrap before the merge (the preview job needs the shared CloudFront resources, the new boundary and the filled `/kcw/ci/e2e-login`), and fill the secrets before the merge (prod routing and previews read them at runtime). Old previews created before the change are destroyed by the old policy's deletes, which the new CI role keeps.

**Verification evidence still needed after the apply** (IAM policy simulation or a throwaway PR; none was run for this change):
- Negative: with the `kcw-gh-ci` policy, `cloudfront:UpdateDistribution`/`TagResource`/`DeleteDistribution` on the prod distribution (tag `kcw:env=prod`) is denied.
- Positive: a preview created with tags (distribution with `kcw:env=preview`, roles with `kcw:pr`) applies and destroys cleanly, using the shared OACs and cache policies.
- Boundary: a preview role of PR 1 cannot read `/kcw/preview/pr-12/*`, the queues or buckets of another PR, or `/kcw/ci`; it reads `/kcw/ci/e2e-login`.

## AR1 slice 2 cutover

Order: owner merges the cutover PR (PR B) first, then runs the bootstrap apply. The old `preview` job is gone after the merge, so no pull_request job needs `kcw-gh-ci` any more.

1. **Plan.** `terraform -chdir=infra/bootstrap plan`. Expect only the `kcw-gh-ci` assume-role policy changing in place: the `...:pull_request` subject is removed, `...:environment:preview-gc` remains. Nothing else changes; `kcw-gh-plan` keeps `pull_request`.
2. **Apply.** `terraform -chdir=infra/bootstrap apply` (owner credentials).
3. **Verify.** A PR's `preview-trusted` run (verify, provision, e2e, teardown) passes; a `pull_request` job that tries `aws-actions/configure-aws-credentials` with `vars.AWS_ROLE_CI_ARN` is refused (for example a throwaway PR step, then closed); the PR-closed `preview-gc` run (now `pull_request_target`) succeeds. Not run for the source change.

## AR1 slice 3 (trusted merge-rules input)

Order: owner applies bootstrap, creates the environment, then merges the slice 3 PR. The new `prod-plan` job of `preview-trusted.yml` runs from `main` only after the merge, and it needs the trust and the environment first. Open PRs need a new push after the merge, because their earlier `ci` run has no `candidate-prod` artifact.

1. **Plan.** `terraform -chdir=infra/bootstrap plan`. Expect only the `kcw-gh-plan` assume-role policy changing in place: `...:environment:prod-plan` is added next to `...:pull_request`. Nothing else changes.
2. **Apply.** `terraform -chdir=infra/bootstrap apply` (owner credentials).
3. **Environment.** Create GitHub environment `prod-plan` and set *Deployment branches* to *Selected branches* with `main` only (no tags, no other branches), like `preview-gc`. No secrets or variables belong to it: `AWS_ROLE_PLAN_ARN` and `TF_STATE_BUCKET` are repository variables.
4. **Merge the PR**, then check on the next PR that the `preview-trusted` run has a green `prod-plan` job and artifact `merge-rules-input`, and that the orchestrator's merge step reads it. Not run for the source change.

## Plan role: trusted path only (2026-11-17)

Removes the `pull_request` subject of `kcw-gh-plan` and the advisory `prod-plan` job of `ci.yml`, which ran candidate code beside the plan role. Order: merge the PR first (the advisory job is gone, so no pull_request job needs the role), then apply bootstrap. Open PRs whose last `ci` run predates the merge need a new push, because their old `ci.yml` still has the job.

1. **Plan.** `terraform -chdir=infra/bootstrap plan`. Expect only the `kcw-gh-plan` assume-role policy changing in place: `...:pull_request` is removed, `...:environment:prod-plan` remains. Nothing else changes.
2. **Apply.** `terraform -chdir=infra/bootstrap apply` (owner credentials).
3. **Verify.** On the next PR, `ci/required` passes without a plan job and the `preview-trusted` run's `prod-plan` job is green. `aws iam get-role --role-name kcw-gh-plan` shows one subject, `environment:prod-plan`.
