type: patch

### Fixed
- **Dependency security updates** — `ws` is now 8.23.4 (CVE-2026-162250, CVE-2026-162251, CVE-2026-162252, CVE-2026-162253) and `js-yaml` 4.3.3 (CVE-2026-162278). All five are high-severity denial-of-service advisories.
- **Container image floors** — the image build now requires OpenSSL 3.5.10-r0 or newer, so it fails instead of shipping a version with known vulnerabilities (CVE-2026-107494 and four of lower severity).
