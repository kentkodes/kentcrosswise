# The fixed SSM Parameter Store SecureString names under /kcw/ and the JSON keys each holds (DESIGN §6, D19, D25, D26).
# The owner creates and edits them in the console (Systems Manager > Parameter Store > Create/Edit parameter, type
# SecureString, value a JSON object with the keys below). Terraform creates no parameter and holds no value; it only
# uses these names to deny the prod deploy role any write to them (BootstrapIsOwnerOnly in iam.tf).

locals {
  parameters = {
    "kcw/prod/web"                = "auth_secret, google_client_id, google_client_secret, owner_email, vapid_public, vapid_private, db_url, db_url_public"
    "kcw/prod/models"             = "anthropic_api_key, typesafe_api_key, langsmith_api_key"
    "kcw/prod/router"             = "deepseek_api_key (read only by the prod web server for entry routing)"
    "kcw/prod/orchestrator"       = "db_url, github_app_client_id, github_app_installation_id, github_app_private_key"
    "kcw/prod/relay"              = "db_url (webhook relay: delivery dedupe in inbound_events, task lookup)"
    "kcw/prod/pipeline"           = "db_url"
    "kcw/prod/migrator"           = "db_url"
    "kcw/prod/origin-verify"      = "origin_verify (long random value; CloudFront sends it to the server, which checks it, D25)"
    "kcw/prod/google-owner-token" = "refresh_token (written by the web app at consent)"
    "kcw/prod/google-demo-token"  = "refresh_token of the dummy calendar account (written by the web app at the demo consent, PL7)"
    "kcw/github/webhook-secret"   = "secret"
    "kcw/github/developer-app"    = "private_key"
    "kcw/github/qa-app"           = "private_key"
    "kcw/github/scraper-app"      = "private_key"
    "kcw/github/docs-app"         = "private_key"
    "kcw/agent/deepseek"          = "deepseek_api_key (agent work jobs, D16)"
    "kcw/ci"                      = "neon_api_key (the preview provisioner key; CI only, never a preview runtime)"
    "kcw/ci/e2e-login"            = "e2e_login (preview login token; read by CI and by the preview server)"
  }
}
