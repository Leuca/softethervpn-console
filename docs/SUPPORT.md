# Support policy

SoftEther VPN Console supports the combinations below. "Best effort"
means that fixes are welcome but do not block a release. Everything else is
unsupported unless stated otherwise.

| Area                  | Supported                                                                                                                         | Best effort or unsupported                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| SoftEther             | Stable 4.44 Build 9807 and Developer 5.02 Build 5187, including later compatible builds in those lines                            | Other JSON-RPC builds from 4.30 Build 9696 are best effort; older builds are unsupported                   |
| Modes and roles       | Standalone server, VPN Bridge, cluster controller/member, server administrator, and standalone Virtual Hub administrator          | Anonymous, client-user, and operating-system account access are unsupported                                |
| Browsers              | Latest two major Chrome, Firefox, Safari, and Edge versions at release time                                                       | Other modern browsers and mobile browsers are best effort; legacy browsers are unsupported                 |
| Integrated deployment | Published archive at `/admin/manager/`, or `build:integrated` with the matching `ASSET_PATH`; host OS and CPU are unrestricted    | Modified artifacts, cross-origin RPC, and unrelated web servers are unsupported                            |
| Managed deployment    | Maintained Linux on x86-64 or ARM64, Node.js 22.15+ (22.x), 24.x, or 26.x, one gateway process, and a trusted HTTPS reverse proxy | Other platforms and proxies are best effort; multi-instance and high-availability gateways are unsupported |

Feature visibility follows the authenticated role and SoftEther's `GetCaps`
response. A supported server may therefore expose only a subset of the console.
Editing, toggling, and deleting Access List rules work on servers without
conditional ACL writes, but the console warns that concurrent changes may
be lost or affect the wrong rule. Conditional writes require server support.
On either server, editing or toggling one rule replaces the whole list. If hub
options would clear username filters or packet simulation settings on other
rules, the console lists those changes and asks for confirmation before saving.

Hub source-IP access control is separate from the packet ACL. Editing it in
either console mode requires a server that supports `SetAcListIfCurrent`.
Stock servers remain readable. A conflict keeps the local edits visible but read-only;
close and reopen the editor to review the latest rules before reapplying them.

Managed login and administrator password entry require a secure browser
context, including the controller password in cluster member settings.
Other member settings can be saved without replacing that password.
In integrated mode, SoftEther already enforces
HTTPS before authenticating the browser or serving the console. For remote
access in managed mode, enforce HTTPS at the reverse proxy in front of the
HTTP gateway. Trusted loopback development remains available.

The server certificate viewer and the DDNS rename check prefer the native
`GetServerPublicCert` RPC in both modes. If the server reports it is
unsupported, the viewer requires a secure browser context and explicit
confirmation before retrieval. Use HTTPS for remote access. The legacy
`GetServerCert` response can include the server's
private key; the viewer only keeps and downloads the public certificate.
DDNS never requests the key pair and skips the optional regeneration prompt
on those servers. Manual certificate import and regeneration remain available.

The upstream `5.2.5188` tag, source defaults, and published Windows binaries
retain the embedded Build 5187 number. Build 5187 is therefore the Developer
baseline tested for 1.0; a locally relabelled build is not required.

Integrated mode must remain same-origin. Managed mode should verify the
SoftEther certificate; its explicit self-signed option is supported for trusted
private servers. The managed gateway is intended for controlled networks.

Compatibility reports should include the console artifact and version,
SoftEther edition/build and mode, administrator role, browser, and managed host
details when applicable. Never publish credentials, cookies, or private keys.
See the [real-server validation record](REAL_SERVER_VALIDATION.md) for current
release evidence and untested matrix rows.
