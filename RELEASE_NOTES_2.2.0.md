# SoftEther VPN Console 2.2.0

## Highlights

- **Try the console without a VPN server.** The
  [browser-only demo](https://luca.magrone.cc/softethervpn-console/) uses
  fictional data and accepts made-up credentials. Try the connection switcher,
  manage sample hubs and users, or generate and download a test certificate.
  Demo actions do not contact a real VPN server.
- **Disconnect all managed connections at once.** The connection switcher
  can sign out all connections known to the current browser, including those
  open in other tabs. Other browsers stay connected. If a disconnect fails,
  the remaining connection can be retried.
- **Improved certificate upload spacing.** The VPN user, cascade, and hub
  certificate editors have consistent upload-field spacing on narrow
  viewports.

## Compatibility

The frontend now uses React 19. The test toolchain moves to Vite 8 and
Vitest 5, and the managed gateway updates its static file and cookie
dependencies. Managed deployments still support Node.js 22.15+ (22.x),
24.x, and 26.x. No new SoftEther server patch or configuration change is
required to upgrade from 2.1.0.

## Upgrade and rollback

**Managed mode:** Extract the managed archive into a new release directory.
From its root, run `npm ci --omit=dev --prefix gateway` before switching the
service to that directory. RPM installs already include these dependencies.
The managed gateway's default listener is now `127.0.0.1:18080`.
For archive installs, update the reverse proxy upstream to match or set
`PORT=8080` in the gateway environment before restarting.
Keep the frontend and gateway together: to roll back, switch both back to
the prepared 2.1.0 installation. Restart the gateway after either change;
this ends managed console sessions. Reload open tabs and sign in again.

**RPM upgrades:** Take the console route offline at the reverse proxy before
upgrading. RPM replaces an untouched sysconfig with the new default and
preserves a locally modified file. After upgrading, set `PORT=8080` in
`/etc/sysconfig/softethervpn-console` to keep the previous listener, or set
the reverse proxy upstream to `127.0.0.1:18080` to use the new default.
DNF can also install the gateway's SELinux policy on targeted-policy hosts.
If you use a custom TCP port with the policy, label it as described in the
[RPM guide](packaging/README.md#changing-the-listener-port). Restart the
gateway and verify its listener before restoring the proxy route.

**Integrated mode:** Schedule a maintenance window for both upgrade and
rollback. Replace the console files under `/admin/manager/` with the target
version (2.1.0 for rollback), restart SoftEther, and reload open tabs.
Restarting SoftEther disconnects active VPN clients.

No console data migration is needed. Rolling back the console does not undo
changes already saved to a VPN server.
