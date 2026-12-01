import { api } from "./vpnrpc_settings";

// GetServerCert can return the private key for a server administrator.
export const readServerPublicCertificate = async () => {
  const result = await api.CallAsync<{ Cert_bin?: string }>("GetServerPublicCert", {});
  return result.Cert_bin || null;
};
