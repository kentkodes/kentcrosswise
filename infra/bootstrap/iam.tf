# GitHub OIDC provider and workflow roles (DESIGN §5). Every trust policy pins the audience
# and exact immutable `sub` values (repo:OWNER@OWNER_ID/REPO@REPO_ID:<context>).

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  # No thumbprint: AWS no longer uses it for this provider (research/infra.md §3).
}

locals {
  oidc_host = "token.actions.githubusercontent.com"

  # kcw-gh-ci (AR1 slice 2): no pull_request subject, so no PR-context job can assume it. Its users are
  # preview-trusted.yml (provision, teardown) and preview-gc.yml (closed-PR cleanup, sweep), all in
  # environment preview-gc (main-only), so agent workflows on main (ref:refs/heads/main) cannot use it.
  # kcw-gh-plan: environment:prod-plan only (main-only), the trusted prod plan of preview-trusted.yml, whose
  # merge-rules input the orchestrator reads. No pull_request job assumes it (the advisory plan of ci.yml is removed).
  role_subs = {
    "kcw-gh-ci"     = ["${local.github_sub}:environment:preview-gc"]
    "kcw-gh-plan"   = ["${local.github_sub}:environment:prod-plan"]
    "kcw-gh-deploy" = ["${local.github_sub}:environment:prod"]
    # Publisher jobs use protected, main-only environments. Work jobs have no AWS trust, except
    # kcw-gh-agent-model below, which reads only the model key.
    "kcw-gh-agent-developer" = ["${local.github_sub}:environment:agent-publish-developer"]
    "kcw-gh-agent-qa"        = ["${local.github_sub}:environment:agent-publish-qa"]
    "kcw-gh-agent-scraper"   = ["${local.github_sub}:environment:agent-publish-scraper"]
    "kcw-gh-agent-docs"      = ["${local.github_sub}:environment:agent-publish-docs"]
    # Work jobs of the three non-QA workers read only the DeepSeek key; environment agent-model deploys from main only.
    "kcw-gh-agent-model" = ["${local.github_sub}:environment:agent-model"]
    # Manual Gutenberg ingest (essay-ingest.yml); the environment deploys from main only.
    "kcw-gh-essay-ingest" = ["${local.github_sub}:environment:essay-ingest"]
  }

  state_arn     = aws_s3_bucket.state.arn
  arn_prefix    = "arn:${local.partition}"
  lambda_arn    = "${local.arn_prefix}:lambda:${local.region}:${local.account_id}"
  logs_arn      = "${local.arn_prefix}:logs:${local.region}:${local.account_id}"
  sqs_arn       = "${local.arn_prefix}:sqs:${local.region}:${local.account_id}"
  ssm_arn       = "${local.arn_prefix}:ssm:${local.region}:${local.account_id}"
  scheduler_arn = "${local.arn_prefix}:scheduler:${local.region}:${local.account_id}"
  iam_arn       = "${local.arn_prefix}:iam::${local.account_id}"
  cf_arn        = "${local.arn_prefix}:cloudfront::${local.account_id}"
  github_apps   = ["developer", "qa", "scraper", "docs"]
  preview_names = "kcw-pr-*"
}

data "aws_iam_policy_document" "trust" {
  for_each = local.role_subs

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:sub"
      values   = each.value
    }
  }
}

resource "aws_iam_role" "github" {
  for_each             = local.role_subs
  name                 = each.key
  assume_role_policy   = data.aws_iam_policy_document.trust[each.key].json
  max_session_duration = 3600
}

# ---------- preview permissions boundary ----------
# Every role that kcw-gh-ci creates must carry this boundary, so a preview Lambda can never do more
# than this, whatever inline policy a PR writes.

data "aws_iam_policy_document" "preview_boundary" {
  # AR1: a preview role reaches only its own PR's resources. The role tag kcw:pr (preview provider
  # default_tags: every role infra/preview and infra/modules/{web,pipelines} create carries it) is
  # substituted into each ARN. Both "kcw-pr-<n>" and "kcw-pr-<n>-*" are listed, never "kcw-pr-<n>*",
  # so pr-1 cannot match pr-12. Preview runtime roles have no IAM actions, so cannot change the tag.
  statement {
    sid     = "Logs"
    actions = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [
      "${local.logs_arn}:log-group:/aws/lambda/kcw-pr-&{aws:PrincipalTag/kcw:pr}:*",
      "${local.logs_arn}:log-group:/aws/lambda/kcw-pr-&{aws:PrincipalTag/kcw:pr}-*:*",
    ]
  }
  statement {
    sid     = "PreviewBuckets"
    actions = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:ListBucket"]
    resources = [
      "${local.arn_prefix}:s3:::kcw-pr-&{aws:PrincipalTag/kcw:pr}",
      "${local.arn_prefix}:s3:::kcw-pr-&{aws:PrincipalTag/kcw:pr}/*",
      "${local.arn_prefix}:s3:::kcw-pr-&{aws:PrincipalTag/kcw:pr}-*",
      "${local.arn_prefix}:s3:::kcw-pr-&{aws:PrincipalTag/kcw:pr}-*/*",
    ]
  }
  statement {
    sid     = "PreviewQueues"
    actions = ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:ChangeMessageVisibility"]
    resources = [
      "${local.sqs_arn}:kcw-pr-&{aws:PrincipalTag/kcw:pr}",
      "${local.sqs_arn}:kcw-pr-&{aws:PrincipalTag/kcw:pr}-*",
    ]
  }
  statement {
    sid       = "PreviewParameters"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/preview/pr-&{aws:PrincipalTag/kcw:pr}/*"]
  }
  # Only the e2e login token; the Neon key in /kcw/ci is for CI alone. The Secrets Manager statement stays
  # until phase 2 of the move to SSM removes it.
  statement {
    sid       = "CiSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["${local.secret_arn}:kcw/ci/e2e-login-??????"]
  }
  statement {
    sid       = "CiParameter"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/ci/e2e-login"]
  }
  # A preview pipeline's Scheduler role (infra/modules/pipelines) carries this boundary and invokes
  # the preview watcher.
  statement {
    sid     = "InvokePreviewFunctions"
    actions = ["lambda:InvokeFunction"]
    resources = [
      "${local.lambda_arn}:function:kcw-pr-&{aws:PrincipalTag/kcw:pr}",
      "${local.lambda_arn}:function:kcw-pr-&{aws:PrincipalTag/kcw:pr}-*",
    ]
  }
}

resource "aws_iam_policy" "preview_boundary" {
  name        = "kcw-preview-boundary"
  description = "Permissions boundary for every role created by kcw-gh-ci (preview Lambdas)."
  policy      = data.aws_iam_policy_document.preview_boundary.json
}

# ---------- kcw-gh-ci: preview stacks ----------

data "aws_iam_policy_document" "ci" {
  statement {
    sid       = "PreviewState"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${local.state_arn}/preview/*"]
  }
  statement {
    sid       = "PreviewStateList"
    actions   = ["s3:ListBucket"]
    resources = [local.state_arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["preview/*"]
    }
  }
  # /kcw/ci holds the Neon key (provisioner); /kcw/ci/e2e-login the preview login token. The Secrets Manager
  # statement stays until phase 2 of the move to SSM removes it.
  statement {
    sid       = "CiSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["${local.secret_arn}:kcw/ci-??????", "${local.secret_arn}:kcw/ci/e2e-login-??????"]
  }
  statement {
    sid       = "CiParameters"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/ci", "${local.ssm_arn}:parameter/kcw/ci/e2e-login"]
  }
  # The shared preview OAC ids (infra/bootstrap/cloudfront-preview.tf); read only.
  statement {
    sid       = "SharedPreviewCloudFrontIds"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/shared/preview-cloudfront/*"]
  }
  statement {
    sid = "PreviewParameters"
    actions = [
      "ssm:PutParameter", "ssm:DeleteParameter", "ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath",
      "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:ListTagsForResource",
    ]
    resources = ["${local.ssm_arn}:parameter/kcw/preview/*"]
  }
  statement {
    sid       = "PreviewFunctions"
    actions   = ["lambda:*"]
    resources = ["${local.lambda_arn}:function:${local.preview_names}"]
  }
  statement {
    sid       = "PreviewEventSourceMappingCreate"
    actions   = ["lambda:CreateEventSourceMapping"]
    resources = ["*"]
    condition {
      test     = "ArnLike"
      variable = "lambda:FunctionArn"
      values   = ["${local.lambda_arn}:function:${local.preview_names}"]
    }
  }
  statement {
    sid = "PreviewEventSourceMappings"
    actions = [
      "lambda:GetEventSourceMapping", "lambda:DeleteEventSourceMapping", "lambda:UpdateEventSourceMapping",
      "lambda:ListTags", "lambda:TagResource", "lambda:UntagResource",
    ]
    resources = ["${local.lambda_arn}:event-source-mapping:*"]
  }
  # Once a mapping is gone, Lambda authorizes GetEventSourceMapping against "*" (not the mapping
  # ARN) and answers AccessDenied instead of NotFound. The provider's delete waiter polls until
  # NotFound, so without this every destroy stopped at the mapping (CI run 39853350799).
  statement {
    sid       = "EventSourceMappingDeleteWaiter"
    actions   = ["lambda:GetEventSourceMapping"]
    resources = ["*"]
  }
  statement {
    sid = "PreviewRolesWithBoundary"
    actions = [
      "iam:CreateRole", "iam:PutRolePolicy",
    ]
    resources = ["${local.iam_arn}:role/${local.preview_names}"]
    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.preview_boundary.arn]
    }
  }
  statement {
    sid = "PreviewRoles"
    actions = [
      "iam:GetRole", "iam:DeleteRole", "iam:TagRole", "iam:UntagRole", "iam:GetRolePolicy", "iam:DeleteRolePolicy",
      "iam:ListRolePolicies", "iam:ListAttachedRolePolicies", "iam:ListInstanceProfilesForRole", "iam:ListRoleTags",
    ]
    resources = ["${local.iam_arn}:role/${local.preview_names}"]
  }
  statement {
    sid       = "PassPreviewRolesToLambda"
    actions   = ["iam:PassRole"]
    resources = ["${local.iam_arn}:role/${local.preview_names}"]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com"]
    }
  }
  # EventBridge Scheduler for preview pipelines (infra/modules/pipelines, only with pipelines_preview).
  # Groups are named kcw-pr-<n>-pipelines; schedules inside them cannot be tagged, so
  # check-preview-clean finds them by group name prefix (ListScheduleGroups/ListSchedules below).
  statement {
    sid = "PreviewScheduleGroups"
    actions = [
      "scheduler:CreateScheduleGroup", "scheduler:DeleteScheduleGroup", "scheduler:GetScheduleGroup",
      "scheduler:TagResource", "scheduler:UntagResource", "scheduler:ListTagsForResource",
    ]
    resources = ["${local.scheduler_arn}:schedule-group/${local.preview_names}"]
  }
  statement {
    sid       = "PreviewSchedules"
    actions   = ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule", "scheduler:GetSchedule"]
    resources = ["${local.scheduler_arn}:schedule/${local.preview_names}/*"]
  }
  statement {
    sid       = "PassPreviewSchedulerRoles"
    actions   = ["iam:PassRole"]
    resources = ["${local.iam_arn}:role/${local.preview_names}-essay-scheduler"]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["scheduler.amazonaws.com"]
    }
  }
  statement {
    sid       = "PreviewBuckets"
    actions   = ["s3:*"]
    resources = ["${local.arn_prefix}:s3:::${local.preview_names}", "${local.arn_prefix}:s3:::${local.preview_names}/*"]
  }
  statement {
    sid       = "PreviewQueues"
    actions   = ["sqs:*"]
    resources = ["${local.sqs_arn}:${local.preview_names}"]
  }
  statement {
    sid = "PreviewLogs"
    actions = [
      "logs:CreateLogGroup", "logs:DeleteLogGroup", "logs:PutRetentionPolicy", "logs:DeleteRetentionPolicy",
      "logs:TagResource", "logs:UntagResource", "logs:ListTagsForResource", "logs:TagLogGroup", "logs:ListTagsLogGroup",
    ]
    resources = ["${local.logs_arn}:log-group:/aws/lambda/${local.preview_names}", "${local.logs_arn}:log-group:/aws/lambda/${local.preview_names}:*"]
  }
  # The provider sends the default tags with CreateFunction, which CloudFront authorizes as
  # cloudfront:TagResource on the function as well.
  statement {
    sid = "PreviewCloudFrontFunctions"
    actions = [
      "cloudfront:UpdateFunction", "cloudfront:PublishFunction", "cloudfront:DeleteFunction", "cloudfront:DescribeFunction",
      "cloudfront:GetFunction", "cloudfront:TagResource", "cloudfront:UntagResource",
    ]
    resources = ["${local.cf_arn}:function/${local.preview_names}"]
  }
  # CreateFunction and CreateDistribution have no resource type in the IAM reference (resource "*"),
  # so they are scoped by the request tag instead.
  statement {
    sid       = "CreatePreviewFunctionsAndDistributions"
    actions   = ["cloudfront:CreateFunction", "cloudfront:CreateDistribution"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/kcw:env"
      values   = ["preview"]
    }
  }
  statement {
    sid       = "TagNewPreviewDistributions"
    actions   = ["cloudfront:TagResource"]
    resources = ["${local.cf_arn}:distribution/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/kcw:env"
      values   = ["preview"]
    }
  }
  statement {
    sid       = "ChangePreviewDistributions"
    actions   = ["cloudfront:UpdateDistribution", "cloudfront:DeleteDistribution", "cloudfront:UntagResource"]
    resources = ["${local.cf_arn}:distribution/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/kcw:env"
      values   = ["preview"]
    }
  }
  # AR1: no Create/Update of OACs or cache policies; previews use the shared ones from
  # infra/bootstrap/cloudfront-preview.tf (Get* is in the read-only statement below). The deletes stay
  # only to destroy legacy previews created before this change; CloudFront refuses to delete an OAC
  # or cache policy that a distribution still uses, so they cannot remove the shared ones.
  statement {
    sid       = "DeleteLegacyPreviewOacAndCachePolicies"
    actions   = ["cloudfront:DeleteOriginAccessControl", "cloudfront:DeleteCachePolicy"]
    resources = ["*"]
  }
  statement {
    sid = "ReadOnlyForRefreshAndCleanCheck"
    actions = [
      "cloudfront:Get*", "cloudfront:List*", "cloudfront:Describe*",
      "lambda:ListEventSourceMappings", "logs:DescribeLogGroups", "ssm:DescribeParameters",
      "acm:ListCertificates", "acm:DescribeCertificate", "acm:GetCertificate", "acm:ListTagsForCertificate", "route53:ListHostedZones", "route53:ListHostedZonesByName",
      "route53:GetHostedZone", "route53:ListResourceRecordSets", "route53:GetChange", "route53:ListTagsForResource",
      "tag:GetResources", "iam:ListRoles", "scheduler:ListScheduleGroups", "scheduler:ListSchedules",
    ]
    resources = ["*"]
  }

  dynamic "statement" {
    for_each = local.has_domain ? [1] : []
    content {
      sid       = "PreviewDnsRecords"
      actions   = ["route53:ChangeResourceRecordSets"]
      resources = [data.aws_route53_zone.this[0].arn]
      condition {
        test     = "ForAllValues:StringLike"
        variable = "route53:ChangeResourceRecordSetsNormalizedRecordNames"
        values   = ["pr-*.preview.${var.domain_name}"]
      }
    }
  }

  # TagNewPreviewDistributions and ChangePreviewDistributions would otherwise let a PR retag a
  # distribution (prod's, say) as preview, then update or delete it. A distribution that already has
  # a kcw:env tag other than preview is untouchable; create-with-tags still works because the
  # resource tag does not exist yet. Residual: a distribution with no kcw:env tag is not protected;
  # prod carries the tag through default_tags.
  statement {
    sid       = "NoTouchingNonPreviewDistributions"
    effect    = "Deny"
    actions   = ["cloudfront:TagResource", "cloudfront:UntagResource", "cloudfront:UpdateDistribution", "cloudfront:DeleteDistribution"]
    resources = ["${local.cf_arn}:distribution/*"]
    condition {
      test     = "Null"
      variable = "aws:ResourceTag/kcw:env"
      values   = ["false"]
    }
    condition {
      test     = "StringNotEquals"
      variable = "aws:ResourceTag/kcw:env"
      values   = ["preview"]
    }
  }
  # No deny on retagging kcw:pr: IAM evaluates iam:TagRole for CreateRole-with-tags against the new
  # tags, so such a deny also blocked role creation (CI run 43628631876). It added nothing either:
  # this role may create any kcw-pr-* role with any kcw:pr tag. The boundary protects against the
  # preview runtime (no IAM actions), not against this role; slice 2 takes candidate code off it.
  statement {
    sid       = "NoBoundaryEscape"
    effect    = "Deny"
    actions   = ["iam:DeleteRolePermissionsBoundary", "iam:PutRolePermissionsBoundary", "iam:AttachRolePolicy", "iam:UpdateAssumeRolePolicy"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "ci" {
  name   = "kcw-gh-ci"
  role   = aws_iam_role.github["kcw-gh-ci"].id
  policy = data.aws_iam_policy_document.ci.json
}

# ---------- kcw-gh-plan: read-only prod plan (trusted prod-plan job of preview-trusted.yml) ----------
# AWS ReadOnlyAccess, minus anything that reads data rather than configuration.

resource "aws_iam_role_policy_attachment" "plan_readonly" {
  role       = aws_iam_role.github["kcw-gh-plan"].name
  policy_arn = "${local.arn_prefix}:iam::aws:policy/ReadOnlyAccess"
}

data "aws_iam_policy_document" "plan" {
  statement {
    sid       = "ProdStateRead"
    actions   = ["s3:GetObject"]
    resources = ["${local.state_arn}/prod.tfstate"]
  }
  # D25: the prod plan needs the origin header value; it is in the prod state anyway.
  statement {
    sid       = "OriginVerifySecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["${local.secret_arn}:kcw/prod/origin-verify-??????"]
  }
  statement {
    sid       = "OriginVerifyParameter"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/prod/origin-verify"]
  }
  statement {
    sid           = "NoOtherSecretValues"
    effect        = "Deny"
    actions       = ["secretsmanager:GetSecretValue"]
    not_resources = ["${local.secret_arn}:kcw/prod/origin-verify-??????"]
  }
  statement {
    sid           = "NoOtherParameterValues"
    effect        = "Deny"
    actions       = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
    not_resources = ["${local.ssm_arn}:parameter/kcw/prod/origin-verify"]
  }
  statement {
    sid    = "NoDataReads"
    effect = "Deny"
    actions = [
      "sqs:ReceiveMessage", "logs:GetLogEvents", "logs:FilterLogEvents", "logs:StartQuery",
      "logs:GetQueryResults", "logs:StartLiveTail", "dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query",
      "dynamodb:Scan", "lambda:InvokeFunction", "lambda:InvokeFunctionUrl",
    ]
    resources = ["*"]
  }
  # KMS decrypt only through Secrets Manager and SSM, which are themselves limited to origin-verify above, and
  # through Lambda, which decrypts function environment variables with the caller's permissions.
  # Without Lambda, refresh reads every function's environment as empty and each prod plan shows a
  # spurious change to environment.0.variables (CI run 39853350799). Function environments hold
  # names only, never secret values (D9).
  # A plain Deny on kms:Decrypt would also block reading that secret: Secrets Manager and SSM decrypt with
  # the caller's permissions (SecureStrings use the aws/ssm key).
  statement {
    sid       = "NoDecryptOutsideSecretsManagerAndLambda"
    effect    = "Deny"
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    condition {
      test     = "StringNotEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${local.region}.amazonaws.com", "ssm.${local.region}.amazonaws.com", "lambda.${local.region}.amazonaws.com"]
    }
  }
  # Object reads only for the prod state and the web bucket's public build output (needed to refresh
  # aws_s3_object): _assets/ (static files) and _cache/ (prerendered public pages, no private data).
  statement {
    sid     = "NoObjectReadsOutsideStateAndAssets"
    effect  = "Deny"
    actions = ["s3:GetObject", "s3:GetObjectVersion"]
    not_resources = [
      "${local.state_arn}/prod.tfstate",
      "${local.arn_prefix}:s3:::kcw-prod-assets-${local.account_id}/_assets/*",
      "${local.arn_prefix}:s3:::kcw-prod-assets-${local.account_id}/_cache/*",
    ]
  }
}

resource "aws_iam_role_policy" "plan" {
  name   = "kcw-gh-plan"
  role   = aws_iam_role.github["kcw-gh-plan"].id
  policy = data.aws_iam_policy_document.plan.json
}

# ---------- kcw-gh-deploy: prod apply (environment prod) ----------

resource "aws_iam_role_policy_attachment" "deploy_poweruser" {
  role       = aws_iam_role.github["kcw-gh-deploy"].name
  policy_arn = "${local.arn_prefix}:iam::aws:policy/PowerUserAccess"
}

data "aws_iam_policy_document" "deploy" {
  statement {
    sid       = "ProdState"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${local.state_arn}/prod.tfstate", "${local.state_arn}/prod.tfstate.tflock"]
  }
  statement {
    sid       = "ProdStateList"
    actions   = ["s3:ListBucket"]
    resources = [local.state_arn]
  }
  statement {
    sid       = "MigratorAndOriginSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["${local.secret_arn}:kcw/prod/migrator-??????", "${local.secret_arn}:kcw/prod/origin-verify-??????"]
  }
  statement {
    sid       = "MigratorAndOriginParameters"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/prod/migrator", "${local.ssm_arn}:parameter/kcw/prod/origin-verify"]
  }
  statement {
    sid = "ProdRoles"
    actions = [
      "iam:CreateRole", "iam:DeleteRole", "iam:GetRole", "iam:TagRole", "iam:UntagRole", "iam:UpdateRole",
      "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:GetRolePolicy", "iam:DeleteRolePolicy",
      "iam:ListRolePolicies", "iam:ListAttachedRolePolicies", "iam:ListInstanceProfilesForRole", "iam:ListRoleTags",
    ]
    resources = ["${local.iam_arn}:role/kcw-prod-*"]
  }
  statement {
    sid       = "PassProdRoles"
    actions   = ["iam:PassRole"]
    resources = ["${local.iam_arn}:role/kcw-prod-*"]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com", "scheduler.amazonaws.com", "events.amazonaws.com"]
    }
  }
  statement {
    sid       = "NoOtherSecretValues"
    effect    = "Deny"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["*"]
    condition {
      test     = "StringNotLike"
      variable = "secretsmanager:SecretId"
      values   = ["${local.secret_arn}:kcw/prod/migrator-??????", "${local.secret_arn}:kcw/prod/origin-verify-??????"]
    }
  }
  statement {
    sid           = "NoOtherParameterValues"
    effect        = "Deny"
    actions       = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
    not_resources = ["${local.ssm_arn}:parameter/kcw/prod/migrator", "${local.ssm_arn}:parameter/kcw/prod/origin-verify"]
  }
  statement {
    sid    = "BootstrapIsOwnerOnly"
    effect = "Deny"
    actions = [
      "secretsmanager:PutSecretValue", "secretsmanager:UpdateSecret", "secretsmanager:DeleteSecret",
      "secretsmanager:PutResourcePolicy", "s3:DeleteBucket", "s3:PutBucketPolicy", "s3:PutBucketVersioning",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = "kcw-gh-deploy"
  role   = aws_iam_role.github["kcw-gh-deploy"].id
  policy = data.aws_iam_policy_document.deploy.json
}

# ---------- essay ingest: reads the pipeline DB and models secrets, writes essay text only ----------

data "aws_iam_policy_document" "essay_ingest" {
  statement {
    sid       = "PipelineSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["${local.secret_arn}:kcw/prod/pipeline-??????"]
  }
  statement {
    sid       = "PipelineParameter"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/prod/pipeline"]
  }
  statement {
    sid       = "PutEssayText"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.pipelines.arn}/essays/text/*"]
  }
  statement {
    sid       = "ModelsSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["${local.secret_arn}:kcw/prod/models-??????"]
  }
  statement {
    sid       = "ModelsParameter"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/prod/models"]
  }
}

resource "aws_iam_role_policy" "essay_ingest" {
  name   = "kcw-gh-essay-ingest"
  role   = aws_iam_role.github["kcw-gh-essay-ingest"].id
  policy = data.aws_iam_policy_document.essay_ingest.json
}

# ---------- agent work jobs: the model key only (environment agent-model) ----------

data "aws_iam_policy_document" "agent_model" {
  statement {
    sid       = "DeepseekKey"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["${local.secret_arn}:kcw/agent/deepseek-??????"]
  }
  statement {
    sid       = "DeepseekKeyParameter"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/agent/deepseek"]
  }
}

resource "aws_iam_role_policy" "agent_model" {
  name   = "kcw-gh-agent-model"
  role   = aws_iam_role.github["kcw-gh-agent-model"].id
  policy = data.aws_iam_policy_document.agent_model.json
}

# ---------- isolated agent publishers: one environment and App key each ----------

data "aws_iam_policy_document" "agent" {
  for_each = toset(local.github_apps)

  statement {
    sid       = "OwnAppKey"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["${local.secret_arn}:kcw/github/${each.key}-app-??????"]
  }
  statement {
    sid       = "OwnAppKeyParameter"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn}:parameter/kcw/github/${each.key}-app"]
  }
  statement {
    sid       = "ReportToOrchestrator"
    actions   = ["sqs:SendMessage"]
    resources = ["${local.sqs_arn}:${var.orchestrator_queue_name}"]
  }
}

resource "aws_iam_role_policy" "agent" {
  for_each = toset(local.github_apps)

  name   = "kcw-gh-agent-${each.key}"
  role   = aws_iam_role.github["kcw-gh-agent-${each.key}"].id
  policy = data.aws_iam_policy_document.agent[each.key].json
}
