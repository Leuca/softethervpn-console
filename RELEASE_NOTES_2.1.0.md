# SoftEther VPN Console 2.1.0

## Highlights

- Generate self-signed certificates for VPN users and cascade clients in the
  browser. Download PEM files or a ZIP containing a password-protected
  PKCS #12 identity. Creating or saving a VPN user sends only the public
  certificate. Creating or saving a cascade sends its client private key to the
  VPN server hosting that cascade; the ZIP also includes the public PEM for
  registration on the destination.
- Confirm server certificate replacement before changing the live certificate
  and key. Server certificate imports reject mismatched PKCS #12 identities
  and ignore reads from superseded file selections.
- The managed gateway limits concurrent login probes and RPCs to eight per
  pinned IP and port and 16 per gateway process. The console retries startup
  reads once after an admission rejection, without replaying writes.

## Server compatibility

- Managed login, Virtual Hub creation, and administrator password entry
  require a secure browser context. This includes entering the controller
  password on a cluster member. Use HTTPS for remote access.
- The server certificate viewer and the optional DDNS hostname check use the
  public-only `GetServerPublicCert` RPC. On servers that do not support it,
  the viewer requires a secure browser context and warns that the legacy
  response can also send the server private key to the browser. The downloaded PEM
  contains only the public certificate. DDNS never uses the legacy read.
- Editing hub source-IP access control requires `SetAcListIfCurrent`.
  Without it the rules remain readable. On supported servers, a conflicting
  save preserves both the server rules and the local draft; reopen the editor
  to review the latest rules before reapplying your changes. This does not
  change packet Access List editing.

## Upgrade and rollback

For managed mode, replace the frontend and gateway together and restart the
gateway. This ends existing managed sessions; reload open tabs and sign in
again. For integrated mode, replace the console files under `/admin/manager/`,
restart SoftEther, and reload open tabs. No console data migration is needed.

To roll back, restore the 2.0.0 artifacts for your deployment mode and repeat
the restart and reload. Rolling back the console does not undo changes
already saved to a VPN server.
