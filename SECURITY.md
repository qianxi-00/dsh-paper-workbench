# Security Policy

## Supported Versions

Security fixes are actively maintained for the latest stable release line:

| Version | Supported |
| --- | --- |
| `2.1.x` | Yes |
| `< 2.1.0` | No (please upgrade to the latest release) |

## Reporting a Vulnerability

Please **do not** open a public GitHub Issue for undisclosed security vulnerabilities.

Instead, report vulnerabilities privately via one of the following channels:

1. **GitHub Private Security Advisories (preferred)**: https://github.com/qianxi-00/dsh-paper-workbench/security/advisories/new
2. **Maintainer Email**: `1964055097@qq.com` (subject prefix `[SECURITY] dsh-paper-workbench`)

When reporting, please include:

- Affected plugin version and DSH host version (`node -v`, OS)
- Steps to reproduce or minimal proof of concept
- Expected impact and any suggested remediation

We aim to acknowledge reports within **72 hours** and provide a fix or mitigation plan for confirmed issues promptly.

## Security Model & Trust Boundaries

`dsh-paper-workbench` is a local-first DeepSeek Harness plugin with zero third-party npm runtime dependencies:

- **Host authentication gate (fail-closed)**: Every plugin HTTP route validates the incoming request through the DSH host connection admission gate (`connection.admit(req)` with fallback to `connection.requestRejection(req)`) before reading request bodies; missing host auth fails closed with HTTP `503`.
- **Loopback isolation**: Standalone and plugin HTTP handlers enforce loopback `Host` / `Origin` / `Sec-Fetch-Site` checks, request body size limits, and strict path-traversal protection.
- **Credential hygiene**: API keys and database credentials are stored only in user-controlled local configuration or environment variables, never committed to source control, logs, archives, or front-end bundles, and are redacted from error messages.
- **Read-only default for external content**: Untrusted HTML and OCR payloads are parsed into structured data before safe DOM rendering; external paper metadata and links reject credential-bearing URLs.
