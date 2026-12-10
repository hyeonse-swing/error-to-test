# Security Policy

## Supported Versions

Security fixes are released on the latest `0.5.x` version of `@ihyeon/error-to-test` published to npm.

| Version | Supported |
| --- | --- |
| Latest `0.5.x` | Yes |
| `< 0.5.0` | No |

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately through GitHub Security Advisories:

- https://github.com/hyeonse-swing/error-to-test/security/advisories/new

Please do not open a public GitHub issue for an unpatched vulnerability.

Include:
- The affected package version and Node.js version.
- Minimal synthetic reproduction steps or input fixtures (do not include real tokens, passwords, or private production logs).
- Impact assessment (for example: local review loopback origin/CSP bypass, path traversal, bundle provenance bypass, or sensitive-data leakage).

## Security Boundaries

- `@ihyeon/error-to-test` runs locally with zero runtime dependencies and makes no outbound network or model calls.
- The local review UI (`error-to-test review`) binds only to `127.0.0.1` and enforces same-origin JSON checks and a strict CSP; it is not intended for external network or multi-user hosting.
- Built-in secret redaction is best-effort; remove private credentials and personal data before sharing exported artifacts.
