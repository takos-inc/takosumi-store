terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 2.0"
    }
  }
}

locals {
  worker_artifact = {
    url    = var.worker_manifest_url
    sha256 = var.worker_manifest_sha256
  }

  # APP_URL is intentionally omitted from worker vars: index.mjs derives the
  # request origin directly from `new URL(request.url).origin`.
  worker_vars = {
    GREETING = trimspace(var.greeting)
  }
}

resource "edge_kv_namespace" "counter" {
  name = "${var.project_name}-counter"
}

resource "edge_worker" "app" {
  name = var.project_name

  spec = {
    compatibility_date = "2026-04-01"
    code = {
      manifest = local.worker_artifact
    }
    vars = local.worker_vars
    bindings = {
      kv = {
        COUNTER = { resource_uid = edge_kv_namespace.counter.id }
      }
    }
  }
}
