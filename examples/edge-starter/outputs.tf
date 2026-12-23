output "worker_name" {
  description = "Portable Edge Worker name."
  value       = edge_worker.app.name
}

output "launch_url" {
  description = "Canonical HTTPS address assigned by the Edge Worker."
  value       = edge_worker.app.url
}

output "app_url" {
  description = "Canonical application origin without trailing slash."
  value       = trimsuffix(edge_worker.app.url, "/")
}

output "edge_resource_ids" {
  description = "Host-assigned Edge 2.0.0 Resource UIDs created for this Starter App."
  value = {
    worker     = edge_worker.app.id
    counter_kv = edge_kv_namespace.counter.id
  }
}
