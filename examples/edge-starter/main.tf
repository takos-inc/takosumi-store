terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 1.0"
    }
  }
}

locals {
  worker_artifact = {
    url    = var.worker_manifest_url
    sha256 = var.worker_manifest_sha256
  }

  # APP_URL is intentionally omitted from worker vars: WorkerEndpoint/1.0.0
  # requires an active WorkerDeployment before creation, and index.mjs derives
  # the request origin directly from `new URL(request.url).origin`.
  worker_vars = {
    GREETING = trimspace(var.greeting)
  }

  worker_bundle_revision = substr(sha256(jsonencode(local.worker_artifact)), 0, 16)
  worker_version_name = "${var.project_name}-ver-${substr(sha256(jsonencode({
    bundle = local.worker_bundle_revision
    vars   = local.worker_vars
    kv     = "${var.project_name}-counter"
  })), 0, 16)}"
}

resource "edge_module_worker" "app" {
  name = var.project_name
}

resource "edge_kv_namespace" "counter" {
  name = "${var.project_name}-counter"
}

resource "edge_worker_bundle" "app" {
  name = "${var.project_name}-bundle-${local.worker_bundle_revision}"
  spec = {
    artifact = local.worker_artifact
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_version" "app" {
  name = local.worker_version_name

  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
    bundle = {
      resource_uid = edge_worker_bundle.app.id
    }
    handlers  = ["fetch"]
    vars_json = jsonencode(local.worker_vars)
    kv_bindings = [{
      name     = "COUNTER"
      resource = { resource_uid = edge_kv_namespace.counter.id }
    }]
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_deployment" "app" {
  name = "${var.project_name}-deployment"
  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
    versions = [{
      worker_version = {
        resource_uid = edge_worker_version.app.id
      }
      weight = 10000
    }]
  }
}

# WorkerEndpoint/1.0.0 requires an active confirmed WorkerDeployment on this
# ModuleWorker before creation and must be destroyed before the deployment.
resource "edge_worker_endpoint" "app" {
  name = "${var.project_name}-endpoint"
  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
  }

  depends_on = [edge_worker_deployment.app]
}
