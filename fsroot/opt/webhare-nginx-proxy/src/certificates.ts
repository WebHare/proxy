import * as child_process from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import { promisify } from "util";

import { type StaticBackend } from "./config.ts";
import * as Tools from "./tools.ts";

const execFile = promisify(child_process.execFile);

/** The webroot for ACME (Let's Encrypt) challenges of static backends, under the data root */
export const acmeWebrootPath = "var/acme-webroot";

const letsEncryptLiveDir = "/etc/letsencrypt/live";

/** The certbot certificate name for a static backend. The prefix keeps them apart from the admin host's certificate,
    which is named after its hostname. It contains an underscore, which hostnames can't, so an admin hostname can never
    look like a static backend's certificate */
function getStaticCertificateName(hostname: string) {
  return `static_${hostname}`;
}

/** The Let's Encrypt certificate of a static backend, or null if we don't have one (yet) */
export function getStaticBackendCertificate(hostname: string) {
  const dir = `${letsEncryptLiveDir}/${getStaticCertificateName(hostname)}`;
  const cert_path = `${dir}/fullchain.pem`;
  const key_path = `${dir}/privkey.pem`;
  return fs.existsSync(cert_path) && fs.existsSync(key_path) ? { cert_path, key_path } : null;
}

/** Check that http://<hostname>/ reaches this proxy, by fetching a file we put in the ACME webroot. Returns why not, or
    null if it does. This keeps us from asking Let's Encrypt for a certificate it can't validate (eg because DNS doesn't
    point to us yet): it only allows 5 failed validations per hostname per hour */
async function probeHostname(hostname: string): Promise<string | null> {
  const challengedir = Tools.ensureStorageDir(`${acmeWebrootPath}/.well-known/acme-challenge`);
  const token = `proxy-probe-${crypto.randomBytes(16).toString("hex")}`;
  const tokenfile = `${challengedir}/${token}`;
  fs.writeFileSync(tokenfile, token);
  try {
    const response = await fetch(`http://${hostname}/.well-known/acme-challenge/${token}`, { redirect: "manual", signal: AbortSignal.timeout(10000) });
    const body = await response.text();
    if (response.status === 200 && body === token)
      return null;
    return `got HTTP status ${response.status} without our probe`;
  } catch (e) {
    return e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e);
  } finally {
    fs.rmSync(tokenfile, { force: true });
  }
}

async function requestCertificate(hostname: string, email: string) {
  // WEBHAREPROXY_CERTBOT_OPTIONS may hold several options, eg '--staging'
  const options = (process.env.WEBHAREPROXY_CERTBOT_OPTIONS || "").split(/\s+/).filter(Boolean);
  const webroot = Tools.ensureStorageDir(acmeWebrootPath);
  await execFile("certbot", [
    "certonly", "-n", "--webroot", "-w", webroot,
    "--cert-name", getStaticCertificateName(hostname), "-d", hostname,
    "--agree-tos", "--email", email,
    ...options
  ], { timeout: 5 * 60 * 1000 });
}

/** Request Let's Encrypt certificates for the static backends that don't have one yet. The nginx configuration with
    these backends must already be applied, as Let's Encrypt validates through their ACME challenge location. Returns
    true if we got a new certificate: the caller should then regenerate the configuration to use it. Renewal is done by
    the 'letsencrypt renew' cron job, which also renews the admin host's certificate
    @param backends - The static backends in the applied configuration (getConfiguredStaticBackends), so an invalid or
      conflicting backend file doesn't stop the others from getting their certificates */
export async function requestMissingCertificates(backends: StaticBackend[]): Promise<boolean> {
  const missing = backends.filter(backend => !getStaticBackendCertificate(backend.hostname));
  if (!missing.length)
    return false;

  const email = process.env.WEBHAREPROXY_LETSENCRYPTEMAIL;
  if (!email) {
    console.log(`[certificates] Not requesting certificates for ${missing.map(backend => backend.hostname).join(", ")}: WEBHAREPROXY_LETSENCRYPTEMAIL is not set`);
    return false;
  }

  let obtained = false;
  for (const backend of missing) {
    const probeError = await probeHostname(backend.hostname);
    if (probeError) {
      console.log(`[certificates] Not requesting a certificate for ${backend.hostname} yet, http://${backend.hostname}/ doesn't reach this proxy: ${probeError}`);
      continue;
    }

    try {
      console.log(`[certificates] Requesting a certificate for ${backend.hostname}`);
      await requestCertificate(backend.hostname, email);
      console.log(`[certificates] Got a certificate for ${backend.hostname}`);
      obtained = true;
    } catch (e) {
      //execFile's error message includes certbot's output
      console.error(`[certificates] Requesting a certificate for ${backend.hostname} failed:`, e instanceof Error ? e.message : e);
    }
  }
  return obtained;
}
