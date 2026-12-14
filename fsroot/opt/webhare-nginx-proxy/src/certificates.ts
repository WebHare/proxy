import * as child_process from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import { promisify } from "util";

import { listStaticBackendHostnames, type StaticBackend } from "./config.ts";
import * as Tools from "./tools.ts";

const execFile = promisify(child_process.execFile);

/** The webroot for ACME (Let's Encrypt) challenges of static backends, under the data root */
export const acmeWebrootPath = "var/acme-webroot";

const letsEncryptLiveDir = "/etc/letsencrypt/live";
const letsEncryptRenewalDir = "/etc/letsencrypt/renewal";

/** The certbot certificate name for a static backend. The prefix tells findUnusedCertificates which certificates are
    ours. It contains an underscore, which hostnames can't: the admin host's certificate is named after its hostname,
    and with eg 'static-' an admin hostname 'static-proxy.example.com' would look like a static backend's certificate */
const staticCertificatePrefix = "static_";

function getStaticCertificateName(hostname: string) {
  return `${staticCertificatePrefix}${hostname}`;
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

/** The certbot certificate names of static backends that no longer have a file in etc/static-backends. Returns nothing
    if a static backend file is unreadable: we then can't tell which hostnames are still in use. Invalid or conflicting
    files do count, so a mistake in a file doesn't cost its backend the certificate */
export function findUnusedCertificates(): string[] {
  if (!fs.existsSync(letsEncryptRenewalDir))
    return [];

  //certbot keeps a renewal configuration per certificate, which 'letsencrypt renew' goes through
  const certnames = fs.readdirSync(letsEncryptRenewalDir)
    .filter(name => name.startsWith(staticCertificatePrefix) && name.endsWith(".conf"))
    .map(name => name.slice(0, -".conf".length));
  if (!certnames.length)
    return [];

  const hostnames = listStaticBackendHostnames();
  if (!hostnames) {
    console.log("[certificates] Not deleting certificates of removed static backends: a static backend file is unreadable");
    return [];
  }
  return certnames.filter(certname => !hostnames.includes(certname.slice(staticCertificatePrefix.length)));
}

/** Delete certificates that findUnusedCertificates returned, so 'letsencrypt renew' stops trying to renew them. Call it
    after applying a configuration generated after findUnusedCertificates, so nginx no longer refers to them (or the
    next reload fails). Only deletes certificates that are still unused, in case a backend was added back meanwhile */
export async function deleteCertificates(certnames: string[]) {
  if (!certnames.length)
    return;

  const stillUnused = findUnusedCertificates();
  for (const certname of certnames.filter(name => stillUnused.includes(name))) {
    try {
      await execFile("certbot", ["delete", "--non-interactive", "--cert-name", certname], { timeout: 60 * 1000 });
      console.log(`[certificates] Deleted certificate ${certname}, its static backend was removed`);
    } catch (e) {
      console.error(`[certificates] Deleting certificate ${certname} failed:`, e instanceof Error ? e.message : e);
    }
  }
}
