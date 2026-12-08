output "worker_name" {
  description = "Portable Edge ModuleWorker name."
  value       = edge_module_worker.app.name
}

output "launch_url" {
  description = "Canonical HTTPS address assigned by the Edge WorkerEndpoint."
  value       = edge_worker_endpoint.app.url
}

output "app_url" {
  description = "Canonical application origin without trailing slash."
  value       = trimsuffix(edge_worker_endpoint.app.url, "/")
}

output "edge_resource_ids" {
  description = "Host-assigned Edge 1.0.0 Resource UIDs created for this Starter App."
  value = {
    worker            = edge_module_worker.app.id
    worker_bundle     = edge_worker_bundle.app.id
    worker_version    = edge_worker_version.app.id
    worker_deployment = edge_worker_deployment.app.id
    worker_endpoint   = edge_worker_endpoint.app.id
    counter_kv        = edge_kv_namespace.counter.id
  }
}
