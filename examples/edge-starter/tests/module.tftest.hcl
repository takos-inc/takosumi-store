mock_provider "edge" {
  mock_resource "edge_worker" {
    defaults = {
      hostname = "v2-startermock.apps.takoserver.com"
      url      = "https://v2-startermock.apps.takoserver.com/"
    }
  }
}

run "zero_config_starter_deploys_with_kv_and_launch_url" {
  command = apply

  assert {
    condition     = edge_worker.app.name == "edge-starter"
    error_message = "Default Worker name must be edge-starter."
  }

  assert {
    condition     = output.launch_url == "https://v2-startermock.apps.takoserver.com/"
    error_message = "launch_url must expose edge_worker.app.url."
  }

  assert {
    condition     = output.app_url == "https://v2-startermock.apps.takoserver.com"
    error_message = "app_url must trim the trailing slash from launch_url."
  }

  assert {
    condition     = !contains(keys(edge_worker.app.spec.vars), "APP_URL")
    error_message = "Worker must not reference its own URL in spec.vars."
  }

  assert {
    condition     = edge_worker.app.spec.vars["GREETING"] == "Hello from Takos Edge!"
    error_message = "Default GREETING must be passed into worker spec.vars."
  }

  assert {
    condition = (
      length(output.edge_resource_ids) == 2 &&
      edge_worker.app.spec.compatibility_date == "2026-04-01" &&
      edge_worker.app.spec.bindings.kv["COUNTER"].resource_uid == edge_kv_namespace.counter.id &&
      output.edge_resource_ids.worker == edge_worker.app.id &&
      output.edge_resource_ids.counter_kv == edge_kv_namespace.counter.id
    )
    error_message = "Both Edge 2.0.0 resources must wire their Host-assigned .id values."
  }
}

run "custom_greeting_updates_vars" {
  command = plan

  variables {
    project_name = "my-counter"
    greeting     = "Welcome to my Edge App"
  }

  assert {
    condition     = edge_worker.app.spec.vars["GREETING"] == "Welcome to my Edge App"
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
