# Builds the read policy for one consumer from SSM SecureString names. Nothing is looked up: the
# parameters hold the secret values, and Terraform must never read or store one (no
# aws_ssm_parameter data source). The owner creates the parameters (docs/runbooks/bootstrap.md).

terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
  }
}

variable "names" {
  description = "SSM SecureString names this consumer may read, e.g. [\"/kcw/prod/web\"]."
  type        = list(string)

  validation {
    condition     = alltrue([for n in var.names : startswith(n, "/")])
    error_message = "Every name must start with a slash (an SSM parameter name)."
  }
}

data "aws_partition" "current" {}
data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  prefix = "arn:${data.aws_partition.current.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter"
  arns   = { for n in var.names : n => "${local.prefix}/${trimprefix(n, "/")}" }
}

# SecureStrings use the AWS-managed aws/ssm key, whose key policy allows decryption through SSM.
data "aws_iam_policy_document" "read" {
  statement {
    sid       = "ReadSecrets"
    actions   = ["ssm:GetParameter"]
    resources = values(local.arns)
  }
}

output "names" {
  description = "The same names."
  value       = var.names
}

output "arns" {
  value = local.arns
}

output "read_policy_json" {
  value = data.aws_iam_policy_document.read.json
}
