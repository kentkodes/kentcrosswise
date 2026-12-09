# infra/prod: everything in production: the web app (P1-11), the orchestrator (P2-06) and the
# sweeper schedule (P2-17).
# Init: terraform init -backend-config="bucket=kentcrosswise-tfstate-<account-id>"

terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.4"
    }
  }

  backend "s3" {
    key          = "prod.tfstate"
    region       = "us-east-1"
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = "us-east-1"

  default_tags {
    tags = {
      "kcw:env"        = "prod"
      "kcw:managed-by" = "terraform"
    }
  }
}

variable "domain_name" {
  description = "Apex domain, e.g. kentcrosswise.com. Empty (default): serve on the CloudFront URL only (D22)."
  type        = string
  default     = ""
}

variable "artifact_dir" {
  description = "OpenNext output of a prod build (pnpm build-web)."
  type        = string
  default     = "../../apps/web/.open-next"
}

variable "orchestrator_package_dir" {
  description = "Orchestrator Lambda code directory (index.mjs exporting handler), built by pnpm build-lambdas (run it before plan/apply)."
  type        = string
  default     = "../../agents/orchestrator/dist"
}

variable "relay_package_dir" {
  description = "Webhook relay Lambda code directory (index.mjs exporting handler), built by pnpm build-lambdas (run it before plan/apply)."
  type        = string
  default     = "../../agents/webhook-relay/dist"
}

variable "sweeper_package_dir" {
  description = "Sweeper Lambda code directory (index.mjs exporting handler), built by pnpm build-lambdas (run it before plan/apply)."
  type        = string
  default     = "../../agents/orchestrator/dist-sweeper"
}

variable "relay_allowed_sender_ids" {
  description = "GitHub account ids the webhook relay accepts events from. Default: the owner (D23) and the five App bot users (P2-07)."
  type        = list(number)
  default = [
    107236483, # kentkodes (owner)
    346712150, # kentcrosswise-orchestrator[bot]
    346713162, # kentcrosswise-dev[bot]
    346713513, # kentcrosswise-qa[bot]
    346713720, # kentcrosswise-scraper[bot]
    346713905, # kentcrosswise-docs[bot]
  ]
}

locals {
  has_domain = var.domain_name != ""
}

# The hosted zone comes from domain registration and the certificate from infra/bootstrap;
# both are looked up, never created here.
data "aws_route53_zone" "this" {
  count        = local.has_domain ? 1 : 0
  name         = var.domain_name
  private_zone = false
}

data "aws_acm_certificate" "this" {
  count       = local.has_domain ? 1 : 0
  domain      = var.domain_name
  statuses    = ["ISSUED"]
  most_recent = true
}

# D25: the CloudFront -> server origin header value. Its own secret (filled by the owner), so the
# PR plan role can read this one value without reading /kcw/prod/web.
locals {
  origin_verify_secret = "/kcw/prod/origin-verify"
}

# The one value Terraform reads: CloudFront needs it as a literal header, and it already sits in state and the
# CloudFront config (modules/web variable origin_verify_value). Every other secret is only named, never read.
data "aws_ssm_parameter" "origin_verify" {
  name            = local.origin_verify_secret
  with_decryption = true
}

# /kcw/prod/router: only the DeepSeek key for entry routing (H3), so the web server never reads the
# orchestrator's models secret (AR1). The web server reads it through KCW_MODELS_SECRET (name kept).
module "web_secrets" {
  source = "../modules/secrets"
  names = [
    "/kcw/prod/web",
    "/kcw/prod/router",
    # The web server reads and rewrites the Google refresh token (writable_secret_names); the parameter is created at consent.
    "/kcw/prod/google-owner-token",
  ]
}

# Essay text (E5 ingest) lives in the owner-created pipelines bucket (infra/bootstrap/pipelines.tf).
# The web server reads only essays/text/* from it; the bucket name is not a secret.
data "aws_caller_identity" "current" {}

locals {
  essay_text_bucket = "kentcrosswise-pipelines-${data.aws_caller_identity.current.account_id}"
}

module "web" {
  source = "../modules/web"

  kcw_env             = "prod"
  name_prefix         = "kcw-prod"
  artifact_dir        = var.artifact_dir
  domain_names        = local.has_domain ? [var.domain_name] : []
  acm_certificate_arn = local.has_domain ? data.aws_acm_certificate.this[0].arn : null
  route53_zone_id     = local.has_domain ? data.aws_route53_zone.this[0].zone_id : null
  secret_names        = module.web_secrets.names

  # Rewritten by the web app (ssm:PutParameter creates a parameter that does not exist yet): the Google refresh
  # tokens at consent (the owner's, and the dummy calendar account's for the public log, PL7). Each is also readable.
  writable_secret_names = ["/kcw/prod/google-owner-token", "/kcw/prod/google-demo-token"]

  # Web-side jobs (apps/web/src/server/jobs): inbox-push on the sweeper's quarter hours so it shares
  # the sweeper's database wake-up.
  scheduled_jobs = {
    "inbox-push" = "cron(0/15 * * * ? *)"
  }

  origin_verify_value       = jsondecode(data.aws_ssm_parameter.origin_verify.value)["origin_verify"]
  origin_verify_secret_name = local.origin_verify_secret
  origin_verify_secret_key  = "origin_verify"

  # Boss console and inbox (P2-14) send to the orchestrator input queue. The queue is SSE-SQS
  # (sqs_managed_sse_enabled), so no KMS permission is needed.
  server_send_queue_arns = [module.orchestrator.queue_arn]

  essay_text_bucket_arn = "arn:aws:s3:::${local.essay_text_bucket}"

  server_environment = {
    KCW_WEB_SECRET               = "/kcw/prod/web"
    KCW_MODELS_SECRET            = "/kcw/prod/router"
    KCW_ORCHESTRATOR_QUEUE_URL   = module.orchestrator.queue_url
    ESSAY_TEXT_BUCKET            = local.essay_text_bucket
    KCW_GOOGLE_TOKEN_SECRET      = "/kcw/prod/google-owner-token"
    KCW_GOOGLE_DEMO_TOKEN_SECRET = "/kcw/prod/google-demo-token"
  }
}

# ---------- orchestrator (P2-06) ----------
# Each Lambda reads only its own secrets (DESIGN §6); env vars carry the names (D9).

module "orchestrator_secrets" {
  source = "../modules/secrets"
  names  = ["/kcw/prod/orchestrator", "/kcw/prod/models"]
}

# Relay (P2-05): the webhook secret, plus its own DB secret so it cannot read the orchestrator's
# App key in /kcw/prod/orchestrator. Both parameters are created by the owner (docs/runbooks/bootstrap.md).
locals {
  relay_webhook_secret = "/kcw/github/webhook-secret"
  relay_db_secret      = "/kcw/prod/relay"
}

module "relay_secrets" {
  source = "../modules/secrets"
  names  = [local.relay_webhook_secret, local.relay_db_secret]
}

module "orchestrator" {
  source = "../modules/orchestrator"

  name_prefix              = "kcw-prod"
  orchestrator_package_dir = var.orchestrator_package_dir
  relay_package_dir        = var.relay_package_dir

  orchestrator_secret_names = module.orchestrator_secrets.names

  relay_webhook_secret_name = module.relay_secrets.names[0]
  relay_db_secret_name      = module.relay_secrets.names[1]
  relay_allowed_sender_ids  = var.relay_allowed_sender_ids

  orchestrator_environment = {
    KCW_ORCHESTRATOR_SECRET = "/kcw/prod/orchestrator"
    KCW_MODELS_SECRET       = "/kcw/prod/models"
  }
}

# ---------- schedules (P2-17) ----------
# The sweeper acts as the orchestrator App: it reads the orchestrator's secret (db_url as orch_rw,
# App credentials) and may only send to the orchestrator queue.

module "scheduler" {
  source = "../modules/scheduler"

  name_prefix              = "kcw-prod"
  sweeper_package_dir      = var.sweeper_package_dir
  orchestrator_secret_name = module.orchestrator_secrets.names[0]
  queue_arn                = module.orchestrator.queue_arn
  queue_url                = module.orchestrator.queue_url
}

output "url" {
  value = module.web.url
}

output "cloudfront_domain_name" {
  value = module.web.cloudfront_domain_name
}

output "distribution_id" {
  value = module.web.distribution_id
}

output "orchestrator_queue_url" {
  value = module.orchestrator.queue_url
}

output "relay_url" {
  description = "Webhook URL for the orchestrator GitHub App (P2-07)."
  value       = module.orchestrator.relay_url
}
