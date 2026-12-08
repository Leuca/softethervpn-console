# SoftEther VPN Console

A web management application for [SoftEther VPN Server](https://github.com/SoftEtherVPN/SoftEtherVPN),
built with [PatternFly 6](https://www.patternfly.org/) and the SoftEther VPN Server
[JSON-RPC API Suite](https://github.com/SoftEtherVPN/SoftEtherVPN/tree/master/developer_tools/vpnserver-jsonrpc-clients/).

[Try the browser-only demo](https://luca.magrone.cc/softethervpn-console/).
Use a made-up password; no VPN server is contacted.

This is the successor to [softethervpn-web-console](https://github.com/Leuca/softethervpn-web-console)
(PatternFly 4 / React 16). The console was ported using the
[PatternFly seed](https://github.com/patternfly/patternfly-react-seed) and now uses
PatternFly 6, React 19, TypeScript 5, and React Router 7.

Before deploying, review the [support](docs/SUPPORT.md) and
[versioning](docs/VERSIONING.md) policies. For upgrade and rollback instructions,
see the [2.2.0 candidate notes](RELEASE_NOTES_2.2.0.md) or the
[2.1.0 stable release notes](RELEASE_NOTES_2.1.0.md).
When upgrading from 1.0.0, also read the
[2.0.0 release notes](RELEASE_NOTES_2.0.0.md).

## Screenshots

**Managed dashboard.** Switch between connected VPN servers without signing out.

![SoftEther VPN Console dashboard with the connection menu open and two sample servers listed.](docs/screenshots/managed-dashboard.png)

**VPN user certificate generation.** Generate a self-signed identity in the browser
and download it as a ZIP containing a password-protected PKCS #12 file.

![Certificate generator with PKCS #12 selected and Download ZIP ready.](docs/screenshots/certificate-zip.png)

## Browser-only demo

`npm run build:demo` writes a standalone static site to `dist-demo/`. Serve
that directory on HTTPS (or localhost for development). No gateway, SoftEther
server, or proxy configuration is needed.

Use **HQ admin**, **Branch admin**, or **Hub admin** to fill the login form,
or enter any made-up password. Connect to `hq.vpn.example` and
`branch.vpn.example` to try the switcher. The demo includes Virtual Hubs,
users, session details and disconnects, packet Access Lists, cascades,
listeners, and public server certificates. Cascade and user certificate
generation and downloads work locally; no VPN tunnel is established.

Non-secret edits are kept separately for each sample server in the current
tab and survive switching and reloads. Use **Reset demo** on the dashboard
to restore both servers without signing out. Typed login values are not stored;
only the selected fixture and scope are kept for the switcher. Passwords and
cascade private keys are never persisted by the demo. Use fictional data
and host the demo on its own origin, separate from a real console.

With the demo running, the browser smoke test is
`DEMO_URL=http://127.0.0.1:8080/ node --test gateway/e2e/browser-demo.mjs`.
It uses the gateway's development dependencies and Chrome
(`CHROME_BIN` can select an installed Chromium binary).

## Releases

[GitHub releases](https://github.com/Leuca/softethervpn-console/releases) provide
separate archives for the two deployment modes:

- `softethervpn-console-vX.Y.Z.tar.gz` contains the integrated frontend bundle.
- `softethervpn-console-managed-vX.Y.Z.tar.gz` contains the managed frontend and
  the compiled Node gateway.

Each archive has a matching `.sha256` file. Download both files into the same
directory and verify an archive before extracting it:

```sh
sha256sum -c softethervpn-console-vX.Y.Z.tar.gz.sha256
```

The published integrated archive uses the stable `/admin/manager/` URL.
Extract it into the external `hamcore` override directory beside the
`vpnserver` executable, then restart the server:

```sh
vpnserver_dir=/usr/local/bin
install -d "$vpnserver_dir/hamcore/wwwroot/admin/manager"
tar -xzf softethervpn-console-vX.Y.Z.tar.gz \
  -C "$vpnserver_dir/hamcore/wwwroot/admin/manager"
```

Open `https://vpn.example.com:5555/admin/manager/` and authenticate
as the server or Virtual Hub administrator. Adjust `vpnserver_dir` to the
directory containing the installed executable.

After extracting a managed archive, install the gateway's production
dependencies and start it with:

```sh
npm ci --omit=dev --prefix gateway
npm --prefix gateway start
```

The gateway listens on plain HTTP and should be placed behind a trusted HTTPS
reverse proxy. See [`gateway/README.md`](gateway/README.md) for its configuration
and TLS boundaries.

## Quick-start

Use Node.js 22.15.0 or later in the 22.x line, 24.x, or 26.x. Release bundles
are built with Node.js 24.

```bash
git clone https://github.com/Leuca/softethervpn-console
cd softethervpn-console
npm ci
npm run start:dev
```

During development the console connects to the VPN server configured in `.env.defaults`.
Create a local `.env` file (gitignored) to point it at your server:

```ini
VPN_DEV_HOST=vpn.example.org
VPN_DEV_PORT=5555
VPN_DEV_HUB=
VPN_DEV_PASSWORD=your-admin-password
```

Leave `VPN_DEV_HUB` empty for server administration. Set it to a Virtual Hub name
when connecting with that hub's administrator credentials.

The development proxy verifies the upstream TLS certificate, including for
loopback connections. Set `VPN_DEV_HOST` to a DNS name or IP address listed in
the certificate's subject alternative names. For a local or private CA, obtain
its public PEM certificate from the administrator through a trusted channel and
start the proxy with:

```sh
NODE_EXTRA_CA_CERTS=/absolute/path/to/ca.pem npm run start:dev
```

Set this in the launch environment, not in `.env`: Node reads the extra CA
certificates at process startup. Restart the proxy after changing the CA.

### Development proxy access

The development listener defaults to `127.0.0.1:9000`. For its bind address,
`HOST` accepts only `127.0.0.1`, `::1`, or `localhost` (bound as `127.0.0.1`).
`VPN_DEV_HOST` selects the upstream VPN server, not the listener.
Only same-origin `POST /api/` requests with an `application/json` content type
are proxied. Use the listener's loopback address or `localhost` and its actual
port; requests without a matching browser Origin are not forwarded.

Loopback does not authenticate local users. Anyone who can reach the proxy can
make RPC calls as the configured VPN administrator without logging in. Run it
only on a trusted single-user machine or in a private network namespace. Do not
forward or publish its port. For shared previews, use the [managed gateway](gateway/README.md)
with per-user VPN login and restrict access to trusted administrators.

### Production builds

Production mode is embedded in the frontend at build time and cannot be changed
at runtime. Each build replaces `dist/`, so archive or deploy one mode before
building the other.

Build an integrated frontend for the VPN server's embedded web server with:

```sh
npm run build:integrated
```

Build and start the managed frontend and Node gateway with:

```sh
npm ci --prefix gateway
npm run build:managed
npm --prefix gateway run build
npm --prefix gateway start
```

For a local managed run, `npm start` performs a non-minified production-mode
frontend build, compiles the gateway, and starts it. The first run populates a
filesystem cache; later starts reuse unchanged frontend modules. Use the regular
`build:managed` command above for release artifacts and final validation.

The integrated artifact calls the same-origin SoftEther `/api/` endpoint and
does not include managed login behavior. The managed artifact requires the
gateway, which handles server selection and login. See
[`gateway/README.md`](gateway/README.md) for its deployment and TLS boundaries.

### Managed connections

In managed mode the header shows the current host, port, and administrator
scope. Open its menu to switch connections, connect another server or hub, or
disconnect the current connection. **Disconnect all connections** signs out
the connections known to this browser after confirmation, without affecting
other browsers. On the login page, **Open connections** lets you resume a
connection or disconnect all of them. Open a connection link in a new tab to work
side by side. Switching back in the same browser tab restores that connection's
last page, hub, and URL-backed tab. Data is fetched again from the selected
server. Only the location is kept in tab storage, never a form draft.
When the shared connection directory is available, disconnecting a connection
removes its saved location from all open console tabs.
Leaving a page with pending edits prompts before discarding them.
The browser indexes opaque connection IDs only. Server and hub names are
retrieved using each connection's private cookie, not written to the index.
Without local storage, existing connection URLs still work in separate tabs.
Use **Disconnect this connection** in each tab in that case.
Reloading a connected tab retains its target. Closing a tab does not log it out.
Connections expire after eight hours or when the gateway restarts. An upgrade
from the unscoped API requires reloading old tabs and logging in again.

### Password manager custom fields

The managed login form exposes stable identifiers for password managers that
support custom fields:

| Field       | Preferred `id`       | Fallback `name` |
| ----------- | -------------------- | --------------- |
| Server host | `managed-login-host` | `host`          |
| Port        | `managed-login-port` | `port`          |
| Virtual Hub | `managed-login-hub`  | `hub`           |

On desktop, the target and credential fields belong to a single native form
so one fill can supply the server host, port, and password together.
Configure those fields on the same password-manager entry as the administrator
password. Prefer the `id` when the password manager supports it. Custom-field
matching is password-manager-specific; the password itself uses the standard
`current-password` autocomplete field. Select **Virtual Hub** under
**Administrator scope** before autofilling a hub login.

For [Bitwarden AutoFill on iOS](https://bitwarden.com/help/auto-fill-ios/), enable
Bitwarden in iOS AutoFill & Passwords and add the managed console URL as a URI
on the vault item. Safari matches the page it has open, so the URI should point
to the gateway that serves the form. Mobile AutoFill does not fill custom
fields. For **Server** scope, save the server administrator password. For
**Virtual Hub** scope, save the hub name as the vault item's **Username** and
the hub password as **Password**. Use **Remember server details on this
browser** to prefill the host and port, then select the matching vault item
from the password field. Check the server details before submitting,
especially when several entries match the same console URL.

## Development scripts

```sh
# Install frontend development/build dependencies
npm ci

# Install gateway dependencies when working on managed deployments
npm ci --prefix gateway

# Start the development server
npm run start:dev

# Build and run the managed frontend and gateway locally
npm start

# Build the integrated frontend (outputs to the "dist" directory)
npm run build:integrated

# Build the integrated frontend at the published release path
npm run build:integrated:release

# Build the managed frontend and gateway
npm run build:managed
npm --prefix gateway run build

# Run the test suite
npm run test

# Run the test suite with coverage
npm run test:coverage

# Run the linter
npm run lint

# Type-check the frontend, gateway, or complete repository
npm run type-check
npm run type-check:gateway
npm run type-check:all

# Run the code formatter
npm run format

# Launch a tool to inspect the bundle size
npm run bundle-profile:analyze
```

## Integrating the console with SoftEther VPN Server

The embedded web server exposes the console below a URL prefix rather than at
the site root. Published archives use `/admin/manager/`. Set `ASSET_PATH` when
building for another prefix. For example:

```sh
ASSET_PATH=/admin/default/ npm run build:integrated
```

Keep the trailing slash so generated asset and base URLs resolve below the
configured prefix.

## Development note

This project is developed with assistance from AI coding tools. All changes
remain subject to maintainer review and the project's testing and CI
requirements.
