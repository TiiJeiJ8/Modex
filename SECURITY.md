# Security policy

**English** · [简体中文](docs/SECURITY_CN.md) · [Documentation](README.md#documentation)

## Scope

Maintainers prioritize issues in the latest stable release and the main branch. Areas of particular interest include LAN pairing, device authorization, chat and file access, terminal permissions, certificates, and desktop updates.

## Report an issue privately

Use [GitHub private vulnerability reporting](https://github.com/TiiJeiJ8/Modex/security/advisories/new) when available. Otherwise, ask for a reporting channel through a private contact listed on the [maintainer’s profile](https://github.com/TiiJeiJ8). Limit any public issue to a request for contact information.

Include the affected versions, system and network details, conditions needed to reproduce the problem, impact, and a redacted example if available. Remove keys, session tokens, QR codes, pairing codes, personal paths, and real user content.

Maintainers will assess the impact, coordinate a fix, and arrange disclosure once a patched version is available. Please keep reproduction details private until coordination is complete.

## Using Modex securely

Use Modex on a trusted local network and protect the local certificate authority’s private key. Paired devices can access chats and associated files on connected services. Revoke access in **Settings → Devices** if a device is lost or its owner no longer needs access. The desktop updater retrieves releases from this repository and verifies the downloaded file’s digest.
