# Security Policy

Maintainer: **[Marek Królikowski (TaKeN)](https://github.com/takenek)**.

Business name: **TaKeN.PL Usługi Informatyczne Marek Królikowski**.

## Supported Versions

| Version | Supported | Runtime requirements |
| --- | --- | --- |
| 1.x (latest) | ✅ | Homebridge **2.0.2+** (**2.3.0+** on Node 26), Node **22.12+ / 24.x / 26.x** |
| 1.x (older) | ❌ | superseded by latest 1.x |
| < 1.0.0 | ❌ | unsupported |

## Reporting a Vulnerability

Please do **not** open public GitHub issues for security vulnerabilities.

Submit security vulnerabilities privately using the
[GitHub private vulnerability reporting form](https://github.com/takenek/homebridge-xiaomi-air-purifier-modern/security/advisories/new).

Include:

- affected version,
- reproduction steps,
- potential impact,
- proposed remediation (if available).

## Protocol security notes

The purifiers' miIO/MIOT protocol has cryptographic limits that the plugin cannot change (MD5, AES-128-CBC with a fixed IV, no forward secrecy). They and the recommended mitigations are described in the README under [Protocol cryptography](./README.md#protocol-cryptography).

## Response SLA

| Severity | Initial triage | Mitigation/patch target |
| --- | --- | --- |
| Critical (RCE, auth bypass, broad compromise) | within **24h** | within **72h** or documented mitigation |
| High | within **72h** | within **14 days** |
| Medium | within **7 days** | next planned release |
| Low | within **14 days** | as capacity allows |

### General communication targets

- Initial triage response: within **72 hours**.
- Status update after triage: within **7 days**.
- Fix timeline depends on severity and exploitability.

## Disclosure

After a fix is released, we will disclose:

- affected versions,
- mitigation/fixed version,
- relevant changelog entry.
