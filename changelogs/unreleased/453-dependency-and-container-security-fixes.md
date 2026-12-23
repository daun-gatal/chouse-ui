type: patch

### Fixed
- **Dependency security updates** — raised minimum versions for `vite` (`>=7.3.8`), `dompurify` (`>=3.5.0`), `papaparse` (`>=5.7.1`), `es-toolkit` (`>=1.53.1`), `parse5` (`>=8.1.1`), `semver` (`>=6.3.2`), `hono` (`>=4.13.26`), and `postcss-selector-parser` (`>=7.1.8`) to address development-server remote code execution, HTML sanitization, code-injection, denial-of-service, and host-header handling vulnerabilities.
- **Container BusyBox security updates** — added minimum Alpine package floors (`>=1.37.0-r24`) for `busybox`, `busybox-binsh`, and `ssl_client` in the production and docs Docker images to patch multiple BusyBox memory-safety and TLS client vulnerabilities.
- **Stale vulnerability exception cleanup** — removed the obsolete `minimatch` 3.1.4 accepted-risk exception from `.trivyignore`, `.grype.yaml`, and `SECURITY.md` now that the advisory no longer applies to the 3.x line.
