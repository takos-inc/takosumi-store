mock_provider "edge" {
  mock_resource "edge_worker_endpoint" {
    defaults = {
      hostname = "v1-startermock.apps.takoserver.com"
      url      = "https://v1-startermock.apps.takoserver.com/"
    }
  }
}

run "zero_config_starter_deploys_with_kv_and_launch_url" {
  command = apply

  assert {
    condition     = edge_module_worker.app.name == "edge-starter"
    error_message = "Default ModuleWorker name must be edge-starter."
  }

  assert {
    condition     = output.launch_url == "https://v1-startermock.apps.takoserver.com/"
    error_message = "launch_url must expose edge_worker_endpoint.app.url."
  }

  assert {
    condition     = output.app_url == "https://v1-startermock.apps.takoserver.com"
    error_message = "app_url must trim the trailing slash from launch_url."
  }

  assert {
    condition     = !contains(keys(jsondecode(edge_worker_version.app.spec.vars_json)), "APP_URL")
    error_message = "WorkerVersion must not read edge_worker_endpoint.app.url; WorkerEndpoint depends on WorkerDeployment."
  }

  assert {
    condition     = jsondecode(edge_worker_version.app.spec.vars_json).GREETING == "Hello from Takos Edge!"
    error_message = "Default GREETING must be passed into worker vars_json."
  }

  assert {
    condition = (
      length(output.edge_resource_ids) == 6 &&
      edge_worker_endpoint.app.spec.worker.resource_uid == edge_module_worker.app.id &&
      one(edge_worker_version.app.spec.kv_bindings).name == "COUNTER" &&
      one(edge_worker_version.app.spec.kv_bindings).resource.resource_uid == edge_kv_namespace.counter.id &&
      one(edge_worker_deployment.app.spec.versions).worker_version.resource_uid == edge_worker_version.app.id &&
      one(edge_worker_deployment.app.spec.versions).weight == 10000
    )
    error_message = "All 6 Edge 1.0.0 resources must wire their Host-assigned .id values."
  }
}

run "custom_greeting_updates_vars_json" {
  command = plan

  variables {
    project_name = "my-counter"
    greeting     = "Welcome to my Edge App"
  }

  assert {
    condition     = jsondecode(edge_worker_version.app.spec.vars_json).GREETING == "Welcome to my Edge App"
    error_message = "Custom greeting must be forwarded to GREETING."
  }
}

run "rejects_non_public_manifest_url" {
  command = plan

  variables {
    worker_manifest_url = "https://127.0.0.1/worker-manifest.json"
  }

  expect_failures = [
    var.worker_manifest_url,
  ]
}
