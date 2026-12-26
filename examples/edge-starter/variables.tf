variable "project_name" {
  description = "Unique resource-name prefix for this Edge Starter installation in the target Edge Space."
  type        = string
  default     = "edge-starter"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,50}[a-z0-9]$", var.project_name))
    error_message = "project_name must be 3-52 lowercase letters, numbers, or hyphens, starting with a letter and ending with a letter or number."
  }
}

variable "greeting" {
  description = "Heading displayed on the Edge Starter landing page."
  type        = string
  default     = "Hello from Takos Edge!"
  nullable    = false

  validation {
    condition     = trimspace(var.greeting) != "" && length(var.greeting) <= 120
    error_message = "greeting must be a non-empty string of at most 120 characters."
  }
}

variable "worker_manifest_url" {
  description = "Public HTTPS URL of the immutable Worker/2.0.0 code JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/takosumi-store/837207928f1f4a4cc359a0edb65bdd6c417b43b6/web/public/artifacts/edge-starter/v2.0.0/worker-manifest.json"
  nullable    = false

  validation {
    condition = (
      length(var.worker_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.worker_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.worker_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.worker_manifest_url)))
    )
    error_message = "worker_manifest_url must be a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "worker_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of the Worker/2.0.0 code JSON manifest bytes."
  type        = string
  default     = "9d2ffaca910afb9854926a71690ce85dbc934dad2c604590913b6d5092e7cb6e"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.worker_manifest_sha256))
    error_message = "worker_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}
