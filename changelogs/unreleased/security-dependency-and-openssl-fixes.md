type: patch

### Fixed
- **Container OpenSSL security updates** — raised the minimum `libcrypto3` and `libssl3` package floor in the Docker image to `3.5.9-r2` to patch multiple High, Medium, and Low OpenSSL denial-of-service and cryptographic vulnerabilities reported by container scanners.
- **Dependency security updates** — updated `cross-spawn` (`>=7.1.0`), `react-router` (`>=8.5.1`), and `ws` (`>=8.23.0`) to address Critical, High, and Moderate security advisories in runtime and transitive dependencies.
