import * as crypto from "crypto";
import * as fs from "fs";
import { getDataPath } from "./tools.ts";
import YAML from "yaml";
import * as z from "zod";
import { storeDiskFile } from "@webhare/system-tools";

export type ClientHost = {
  ports: Array<{
    port: number;
    ipv6: boolean;
    ssl: boolean;
  }>;
  ssl_keypair: string;
  servernames: string[];
};

export type Client = {
  id: string;
  proxyid: number;
  version: number;
  reverseaddress: string;
  lastset: string;
  lastregistration: number;
  certificates: Array<{
    name: string;
    keyfile: string;
    chainfile: string;
  }>;
  hosts: ClientHost[];
  ssl_ciphers?: string;
};

type Config = {
  portnumber: number;

  secretkey: string;
  clients: Client[];
  counter: number;

  localhostport?: number;
};

export const currentConfig: Config = {
  portnumber: 5443,

  secretkey: "",

  clients: new Array<Client>,
  counter: 0,
};

let waitpromise: Promise<number> | null = null;
let waitresolve: ((value: number) => void) | null = null;

const TweaksFileFormat = z.strictObject({
  server: z.record(z.string(),
    z.strictObject({
      urls: z.array(
        z.strictObject({
          regexp: z.string(),
          blockWithStatus: z.number({})
        }))
    }).partial()
  )
}).partial();

export type ConfigTweaks = z.infer<typeof TweaksFileFormat>;

export type HostTweaks = NonNullable<ConfigTweaks["server"]>[string];

export function loadTweaks(): ConfigTweaks {
  const tweaksFile = getDataPath("etc/tweaks.yml");
  if (fs.existsSync(tweaksFile)) {
    return TweaksFileFormat.parse(YAML.parse(fs.readFileSync(tweaksFile, "utf8")));
  }
  return {};
}

/* A hostname we can safely put in the nginx configuration and request a certificate for: lowercase DNS labels, at
   least two of them, no wildcards */
const hostnameRegExp = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/* The host part of an upstream URL: an IPv4 address or a bracketed IPv6 address, with an optional port. nginx resolves
   hostnames in proxy_pass when it loads its configuration and refuses to start if that fails, which would take down
   every site on the proxy. This also refuses characters that new URL() accepts in hostnames, such as ';', '{' and
   quotes, which would inject nginx directives */
const upstreamHostRegExp = /^([0-9]{1,3}(\.[0-9]{1,3}){3}|\[[0-9a-f:.]+\])(:[0-9]{1,5})?$/;

/** Parse an upstream URL, eg http://127.0.0.1:18080, and return it as protocol and host only */
function parseUpstream(upstream: string, ctx: z.RefinementCtx) {
  let url;
  try {
    url = new URL(upstream);
  } catch {
    ctx.addIssue({ code: "custom", message: `Invalid upstream URL '${upstream}'` });
    return z.NEVER;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    ctx.addIssue({ code: "custom", message: `Upstream '${upstream}' must be an http: or https: URL` });
  else if (url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    ctx.addIssue({ code: "custom", message: `Upstream '${upstream}' must not contain credentials, a path, a query or a fragment` });
  else if (!upstreamHostRegExp.test(url.host))
    ctx.addIssue({ code: "custom", message: `Upstream '${upstream}' must use an IP address, not '${url.host}'` });
  return `${url.protocol}//${url.host}`;
}

const StaticBackendFileFormat = z.strictObject({
  hostname: z.string().regex(hostnameRegExp, "The hostname must be a lowercase DNS name without wildcards"),
  upstream: z.string().transform(parseUpstream)
});

export type StaticBackend = {
  hostname: string;
  /** The upstream as protocol and host, eg http://127.0.0.1:18080 */
  upstream: string;
  /** The file that configured this backend */
  file: string;
};

/** The folder with the static backends, one *.yml file per backend */
export const staticBackendsPath = "etc/static-backends";

/** The static backend files: only *.yml, so temporary files (eg servermgmt's <name>.yml.tmp) and editor backups are
    ignored. Sorted to keep the generated configuration stable */
function listStaticBackendFiles() {
  const backendsDir = getDataPath(staticBackendsPath);
  if (!fs.existsSync(backendsDir))
    return [];
  return fs.readdirSync(backendsDir).filter(name => name.endsWith(".yml") && !name.startsWith(".")).sort().map(name => `${backendsDir}/${name}`);
}

/** The hostnames in all static backend files, also the files that are invalid or conflict and are left out of the
    configuration. Returns null if a file is unreadable or has no hostname: we then don't know all hostnames in use */
export function listStaticBackendHostnames(): string[] | null {
  const hostnames: string[] = [];
  for (const file of listStaticBackendFiles()) {
    let parsed;
    try {
      parsed = YAML.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || typeof parsed.hostname !== "string")
      return null;
    //Normalized, so a file whose only mistake is the case of its hostname still keeps that hostname's certificate
    hostnames.push(parsed.hostname.trim().toLowerCase());
  }
  return hostnames;
}

/** Read the static backends from etc/static-backends/*.yml
    @param onError - Called for an invalid file or a hostname that another file already uses. That file is then skipped.
      Without onError, these throw */
export function loadStaticBackends(onError?: (message: string) => void): StaticBackend[] {
  const backends: StaticBackend[] = [];
  for (const file of listStaticBackendFiles()) {
    let error;
    try {
      const parsed = StaticBackendFileFormat.safeParse(YAML.parse(fs.readFileSync(file, "utf8")));
      if (!parsed.success)
        error = `Invalid static backend ${file}: ${z.prettifyError(parsed.error)}`;
      else if (backends.some(backend => backend.hostname === parsed.data.hostname))
        error = `Static backend ${file} uses hostname '${parsed.data.hostname}', which is already configured by ${backends.find(backend => backend.hostname === parsed.data.hostname)!.file}`;
      else
        backends.push({ ...parsed.data, file });
    } catch (e) { //eg a YAML syntax error
      error = `Invalid static backend ${file}: ${e instanceof Error ? e.message : String(e)}`;
    }

    if (error) {
      if (!onError)
        throw new Error(error);
      onError(error);
    }
  }
  return backends;
}

/// Read the last valid configuration from disk
export async function readSavedConfiguration() {
  try {
    const saved_config = fs.readFileSync(getDataPath("var/config.json"), "utf-8");
    if (saved_config) {
      const parsed_config = JSON.parse(saved_config);
      if (parsed_config) {
        currentConfig.clients = parsed_config.clients;
        currentConfig.counter = parsed_config.counter || 1;
        console.log("[configserver] Read persistent configuration from disk");
      }
    }
  } catch (e) {
    console.log("[configserver] No persistent configuration found on disk, starting with empty configuration", String(e));
  }

  try {
    currentConfig.secretkey = fs.readFileSync(getDataPath("etc/secret.key"), "utf8").trim();
  } catch (e) {
    console.log("[configserver] No persistent key on disk, regenerate", String(e));
  }

  if (!currentConfig.secretkey) {
    //only write the key if we just created it, not every config save
    currentConfig.secretkey = crypto.randomBytes(32).toString("hex");
    await storeDiskFile(getDataPath("etc/secret.key"), currentConfig.secretkey + "\n");
    console.log("[configserver] Written key to disk");
  }

  await saveConfiguration();
}

export async function saveConfiguration() {
  ++currentConfig.counter;

  // Save the current valid config to disk
  const saved_config = JSON.stringify(
    {
      clients: currentConfig.clients,
      counter: currentConfig.counter
    }, null, 2); //prettify output

  await storeDiskFile(getDataPath("var/config.json"), saved_config, { overwrite: true });

  if (waitresolve) {
    waitresolve(currentConfig.counter);
    waitpromise = null;
    waitresolve = null;
  }

  console.log('Saved config counter=', currentConfig.counter, 'clients=', currentConfig.clients.map(c => c.id));
}

export function waitForConfigChange(counter: number) {
  if (counter !== currentConfig.counter)
    return Promise.resolve(currentConfig.counter);
  if (!waitpromise)
    waitpromise = new Promise(resolve => waitresolve = resolve);
  return waitpromise;
}
