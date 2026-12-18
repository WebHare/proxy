
import * as fs from "fs";
import * as crypto from "crypto";
import * as child_process from "child_process";
import * as process from "process";

import * as config from "./config.ts";
import { acmeWebrootPath, getStaticBackendCertificate } from "./certificates.ts";
import * as Tools from "./tools.ts";

export const min_supported_version = 1;
export const max_supported_version = 1;

type Port = config.ClientHost["ports"][number];

function isSamePort(a: Port, b: Port) {
  // The booleans might be undefined
  return a.port === b.port && !a.ipv6 === !b.ipv6 && !a.ssl === !b.ssl;
}

/** WebHare 4.30's default cipher list, used for the hosts the proxy serves itself */
const defaultSSLCiphers = "ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-SHA384:ECDHE-ECDSA-AES256-SHA:ECDHE-ECDSA-AES128-SHA256:ECDHE-ECDSA-AES128-SHA:ECDHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA:ECDHE-RSA-AES128-SHA256:ECDHE-RSA-AES128-SHA:DHE-RSA-AES256-GCM-SHA384:DHE-RSA-CHACHA20-POLY1305:DHE-RSA-AES128-GCM-SHA256:DHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA:DHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA";

/** Where nginx listens for the hosts the proxy serves itself (the admin host) */
type ListenSettings = {
  ip4bindto: string;
  port_insecure: number;
  port_secure: number;
};

/** The IPv6 and IPv4 listen directives for a port */
function listenDirectives(listen: ListenSettings, ssl: boolean, indent: string) {
  const port = ssl ? listen.port_secure : listen.port_insecure;
  const suffix = ssl ? " ssl" : "";
  return `${indent}listen [::]:${port}${suffix};\n${indent}listen ${listen.ip4bindto}${port}${suffix};\n`;
}

/** Locations that block URLs, from the tweaks in tweaks.yml */
function generateTweakLocations(hostTweaks: config.HostTweaks) {
  let result = "";
  for (const url of hostTweaks?.urls || []) {
    result += `    # Host tweak for URL ${url.regexp}
    location ~* ${url.regexp} {
      return ${url.blockWithStatus};
    }
`;
  }
  return result;
}

function generateLocationConfig(client: config.Client, host: config.ClientHost, upstreamurl: string, hostTweaks: config.HostTweaks) {
  // client_max_body_size: html5 uploads only require 10m, but module pushes need more. we'll settle for this for webdav too then
  let result = `
    proxy_http_version    1.1;
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_read_timeout    600s;
    client_max_body_size  700m;\

    location /
    {
      proxy_set_header      Connection "";
      proxy_pass            ${upstreamurl};
      proxy_set_header      Host $http_host;
      proxy_set_header      X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header      X-Forwarded-Proto $scheme;
      proxy_set_header      X-WebHare-Proxy ${client.proxyid};
      # WebHare trusts X-WH-Proxy (client IP, scheme, binding) over X-Forwarded-For: never pass on the client's
      proxy_set_header      X-WH-Proxy "";
      add_header            X-Accel-Redirect $upstream_http_x_next_accel_redirect;
      proxy_hide_header     X-Next-Accel-Redirect;
      add_header            X-Accel-Buffering $upstream_http_x_next_accel_buffering;
      proxy_hide_header     X-Next-Accel-Buffering;
      proxy_hide_header     X-WebHare-ProxyOptions;
      proxy_hide_header     Server-Timing;
      add_header            Server-Timing $servertiming;\n
    }
`;

  result += generateTweakLocations(hostTweaks);

  result += `    # Standard config: forward websockets
    location ~* \\.whsock$
    {
      proxy_http_version    1.1;
      proxy_set_header      Upgrade $http_upgrade;
      proxy_set_header      Connection "upgrade";
      proxy_pass            ${upstreamurl};
      proxy_set_header      Host $http_host;
      proxy_set_header      X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header      X-Forwarded-Proto $scheme;
      proxy_set_header      X-WebHare-Proxy ${client.proxyid};
      # WebHare trusts X-WH-Proxy (client IP, scheme, binding) over X-Forwarded-For: never pass on the client's
      proxy_set_header      X-WH-Proxy "";
    }
`;
  return result;
}


type StaticBackendSettings = {
  listen: ListenSettings;
  serverprolog: string;
  ssl_config_dir: string;
  acme_webroot: string;
  tweaks: config.ConfigTweaks;
};

/** The server blocks for a static backend (etc/static-backends/*.yml): plain HTTP only answers ACME challenges and redirects to
    HTTPS (the backend may use basic authentication, which mustn't go over plain HTTP) */
function generateStaticBackendConfig(backend: config.StaticBackend, settings: StaticBackendSettings) {
  // Until we have a certificate for the hostname, use the self-signed default certificate so the configuration is valid
  const { cert_path, key_path } = getStaticBackendCertificate(backend.hostname)
    ?? { cert_path: `${settings.ssl_config_dir}/ssl.crt`, key_path: `${settings.ssl_config_dir}/ssl.key` };

  return `
  # Static backend ${backend.hostname}
  server {
${settings.serverprolog}${listenDirectives(settings.listen, false, "    ")}    server_name ${backend.hostname};

    location ^~ /.well-known/acme-challenge/ {
      root ${settings.acme_webroot};
    }
    location / {
      return 301 https://${backend.hostname}$request_uri;
    }
  }

  server {
${settings.serverprolog}${listenDirectives(settings.listen, true, "    ")}    server_name ${backend.hostname};
    ssl_certificate ${cert_path};
    ssl_certificate_key ${key_path};
    ssl_ciphers ${defaultSSLCiphers};

    proxy_http_version    1.1;
    proxy_read_timeout    600s;
    client_max_body_size  100m;

    location / {
      proxy_pass            ${backend.upstream};
      proxy_set_header      Host $host;
      proxy_set_header      X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header      X-Forwarded-Proto $scheme;
      proxy_set_header      X-Forwarded-Host $host;
${backend.upstream.startsWith("https:") ? "      proxy_ssl_server_name on;\n" : ""}    }
${generateTweakLocations({ urls: settings.tweaks.server?.[backend.hostname]?.urls ?? [] })}  }
`;
}

/** Whether a WebHare's current registration (not the one it's sending now) has a server name */
function hadServerName(clientid: string, servername: string) {
  const current = config.currentConfig.clients.find(client => client.id === clientid);
  return Boolean(current?.hosts.some(host => host.servernames.some(name => name.toLowerCase() === servername)));
}

/** Check static backends against the admin hostname and the hostnames registered by WebHares. nginx would only warn
    about a duplicate server_name and use the first server block, so one of them would silently stop working.
    A WebHare that's registering now (override_client) is refused if it newly claims the hostname of a static backend.
    For other conflicts the static backend is left out (a WebHare that already had the hostname keeps it)
    @param onConflict - Called for a static backend that's left out. Without onConflict, these conflicts throw
    @returns The static backends without conflicts */
function checkStaticBackendConflicts(staticBackends: config.StaticBackend[], clients: config.Client[], adminhostname: string | undefined, override_client: config.Client | undefined, onConflict?: (message: string) => void) {
  return staticBackends.filter(backend => {
    let conflict = '';
    if (adminhostname && backend.hostname === adminhostname.toLowerCase())
      conflict = `Static backend '${backend.hostname}' (${backend.file}) is the admin hostname of this proxy`;

    for (const client of clients)
      if (client.hosts.some(host => host.servernames.some(name => name.toLowerCase() === backend.hostname))) {
        conflict = `Hostname '${backend.hostname}' is a static backend of this proxy (${backend.file}) and can't also be registered by WebHare '${client.id}'`;
        if (client === override_client && !hadServerName(client.id, backend.hostname))
          throw new Error(conflict);
      }

    if (!conflict)
      return true;
    if (!onConflict)
      throw new Error(conflict);
    onConflict(conflict);
    return false;
  });
}

/** The static backends that a (non-strict) generated configuration includes: valid and without conflicts. Doesn't log
    the ones it leaves out, generating the configuration already did that */
export function getConfiguredStaticBackends() {
  const ignore = () => { };
  return checkStaticBackendConflicts(config.loadStaticBackends(ignore), config.currentConfig.clients, process.env["WEBHAREPROXY_ADMINHOSTNAME"], undefined, ignore);
}

/** Generate the nginx configuration
    @param override_client - A WebHare that's registering: use this configuration for it
    @param options.strict - Throw for invalid or conflicting static backends instead of leaving them out. Used by
      --regenerate: whoever changed a static backend learns about the problem. The configserver itself must keep working
      for the WebHares despite a bad static backend file */
export function generateNginxConfig(override_client?: config.Client, options?: { strict?: boolean }) {
  const tweaks = config.loadTweaks();
  let configFile = "";

  configFile += `
user nginx;
worker_processes auto;
error_log ${Tools.getDataPath("log/error.log")} info;
error_log ${Tools.getDataPath("log/emerg.log")} emerg;
pid ${Tools.getDataPath("var/nginx.pid")};

include             ${Tools.getDataPath("etc/nginx-other/*.conf")};

events {
  worker_connections 25000;
}

http {
  resolver 8.8.8.8 8.8.4.4; # FIXME or use the parent machine's local unbound

  # Alphabetical index of variables: http://nginx.org/en/docs/varindex.html
  log_format  main  '$remote_addr - $remote_user [$time_local] "$request" '
                    '$status $body_bytes_sent "$http_referer" '
                    '"$http_user_agent" $host $server_port $content_length '
                    '"$sent_http_content_type" $upstream_addr $ssl_protocol $ssl_cipher'
                    'rqt=$request_time uct=$upstream_connect_time uht=$upstream_header_time urt=$upstream_response_time';

  access_log ${Tools.getDataPath("log/access.log")} main;
  large_client_header_buffers 4 16k;

  sendfile            on;
  tcp_nopush          on;
  tcp_nodelay         on;
  keepalive_timeout   65;
  types_hash_max_size 2048;

  include             ${process.env.WEBHAREPROXY_FSROOT}opt/webhare-nginx-proxy/src/data/mime.types;
  include             ${Tools.getDataPath("etc/nginx-http/*.conf")};
  default_type        application/octet-stream;

  server_names_hash_bucket_size 256;

  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_dhparam ${process.env.WEBHAREPROXY_FSROOT}opt/webhare-nginx-proxy/src/data/ffdhe3072.pem;

  ssl_prefer_server_ciphers on;
  ssl_session_cache shared:SSL:10m;
  ssl_session_timeout 10m;

  #20 m = about 160.000 keys
  proxy_cache_path ${Tools.getDataPath("cache/maincache")} levels=1:2 keys_zone=maincache:20m max_size=10g inactive=240m use_temp_path=off;
  proxy_cache_path ${Tools.getDataPath("cache/authcache")} levels=1:2 keys_zone=authcache:10m max_size=1g  inactive=60m  use_temp_path=off;

  # Ensure Range support for file/image cache requests (they would return 200 on first hit was SendWebFile doesn't do Range)
  proxy_force_ranges on ;

  gzip on;
  gzip_vary on;
  gzip_proxied no_etag;
  gzip_types text/xml application/json application/xml text/css application/javascript text/plain text/csv text/calendar text/x-vcard;

  # Support larger headers and upstream responses. Larger headers were needed to deal with larger data in wrdauth JWT and frontend data.
  proxy_buffer_size          128k;
  proxy_buffers              4 256k;
  proxy_busy_buffers_size    256k;

  # Detect text/html, only those have use for IP info
  map $upstream_http_content_type $upstream_content_type
  {
    "~^text/html" html;
    default "";
  }
  # The upstream's own Server-Timing, preceded by a comma, to append to ours. Empty if the upstream sent none
  map $upstream_http_server_timing $upstream_servertiming_suffix
  {
    "" "";
    default ',$upstream_http_server_timing';
  }
  map "$upstream_content_type:$upstream_http_x_webhare_proxyoptions" $servertiming
  {
    # Look for word (\\b..\\b) 'addremoteip' option (X-WebHare-ProxyOptions) enabled on a HTML (text/html) file. If set, we'll add the remote address. Quoted so it doesn't get truncated at ipv6 :
    ~^html:.*\\baddremoteip\\b 'remoteip;desc="$remote_addr"$upstream_servertiming_suffix';
    default '$upstream_http_server_timing';
  }
`;
  const allports: Port[] = [];

  let ip4bindto = process.env["WEBHAREPROXY_BINDTO_IPV4"] || '';
  if (ip4bindto)
    ip4bindto += ':';

  const port_insecure = parseInt(process.env["WEBHAREPROXY_INSECUREPORT"] || "0") || 80;
  const port_secure = parseInt(process.env["WEBHAREPROXY_SECUREPORT"] || "0") || 443;
  const listen: ListenSettings = { ip4bindto, port_insecure, port_secure };

  const ssl_config_dir = Tools.ensureStorageDir("etc/ssl_config");
  const serverprolog = "    server_tokens off;\n    http2 on;\n";

  const adminhostname = process.env["WEBHAREPROXY_ADMINHOSTNAME"];
  let certpath = `/etc/letsencrypt/live/${adminhostname}/fullchain.pem`;
  let keypath = `/etc/letsencrypt/live/${adminhostname}/privkey.pem`;
  if (!fs.existsSync(certpath)) {
    certpath = `${ssl_config_dir}/${adminhostname}.crt`;
    keypath = `${ssl_config_dir}/${adminhostname}.key`;
  }

  if (adminhostname) {
    configFile += `
    server {
      ${serverprolog}
${listenDirectives(listen, false, "      ")}${listenDirectives(listen, true, "      ")}      server_name ${adminhostname};
      ssl_certificate ${certpath};
      ssl_certificate_key ${keypath};

      #WebHare 4.30 default cipher list:
      ssl_ciphers ${defaultSSLCiphers};

      proxy_http_version    1.1;
      #  proxy_request_buffering off;
      #  proxy_buffering off;
      proxy_read_timeout    600s;
      client_max_body_size  700m;
      root ${process.env.WEBHAREPROXY_FSROOT}/opt/adminhost/web/ ;

      location /admin/
      {
        proxy_pass http://127.0.0.1:5080/;
      }

      include ${Tools.getDataPath("etc/nginx-adminserver/*.conf")};
    }
`;
  }

  const clients = [...config.currentConfig.clients];
  if (override_client) {
    const idx = clients.findIndex(c => c.id === override_client.id);
    if (idx !== -1)
      clients[idx] = override_client;
    else
      clients.push(override_client);
  }

  const leaveOut = options?.strict ? undefined : (error: string) => console.error(`[configserver] Leaving out static backend: ${error}`);
  const staticBackends = checkStaticBackendConflicts(config.loadStaticBackends(leaveOut), clients, adminhostname, override_client, leaveOut);

  clients.forEach(client => {
    if (client.version < min_supported_version || client.version > max_supported_version) {
      throw new Error("This Nginx installation does not support request format " + client.version + ", allowed are " + min_supported_version + "-" + max_supported_version);
    }

    let upstreamurl = '';
    if (client.proxyid && client.reverseaddress) {
      const upstreamname = client.reverseaddress.replaceAll(/[:.-/]/g, '_');
      //recreate a http:// or https:// url to match the original address
      upstreamurl = client.reverseaddress.split(':')[0] + "://" + upstreamname;

      configFile += `
  upstream ${upstreamname} {
    server ${new URL(client.reverseaddress).host};
    keepalive 60;
  }
`;
    }

    // Process all the certificates from this client
    const certs: Record<string, { cert_path: string; key_path: string }> = {};
    client.certificates.forEach(cert => {
      const sha256 = crypto.createHash("sha256");
      const hash = sha256.update(cert.keyfile + "\t" + cert.chainfile, "utf8").digest("hex");

      const keys_dir = Tools.ensureStorageDir("keystore");

      const ssl_path_key = keys_dir + "/" + hash + ".key";
      const ssl_path_cert = keys_dir + "/" + hash + ".crt";

      fs.writeFileSync(ssl_path_key + ".tmp", cert.keyfile);
      fs.renameSync(ssl_path_key + ".tmp", ssl_path_key);
      fs.writeFileSync(ssl_path_cert + ".tmp", cert.chainfile);
      fs.renameSync(ssl_path_cert + ".tmp", ssl_path_cert);

      certs[cert.name] = { cert_path: ssl_path_cert, key_path: ssl_path_key };
    });

    client.hosts.forEach(host => {
      configFile += "  server { \n" + serverprolog;

      host.ports.forEach(port => {
        if ((port.port === 80 && port.ssl) || (port.port === 443 && (!port.ssl || !host.ssl_keypair)))
          return;

        // Only allow port 80 and 443 and remap them
        let portnr;
        if (port.port === 80)
          portnr = port_insecure;
        else if (port.port === 443)
          portnr = port_secure;
        else
          return;

        configFile +=
          `    listen ${port.ipv6 ? "[::]:" : ip4bindto}${portnr}${port.ssl ? " ssl" : ""};\n`;

        if (!allports.some(a => isSamePort(a, port)))
          allports.push(port);
      });

      configFile +=
        `    server_name ${host.servernames.join(" ")};\n`;

      const cert = certs[host.ssl_keypair];
      if (cert) { //if the referred cert was actually shipped.. (WH pre-5.4 would mention a nonexisting 'fallback' certificate)
        configFile +=
          "    ssl_certificate " + cert.cert_path + ";\n"
          + "    ssl_certificate_key " + cert.key_path + ";\n";

        if (client.ssl_ciphers) {
          configFile +=
            "    ssl_ciphers " + client.ssl_ciphers + ";\n";
        }
      }

      const hostTweaks: config.HostTweaks = {
        urls: []
      };
      for (const [server, serverTweaks] of Object.entries(tweaks?.server || {})) {
        if (host.servernames.includes(server)) {
          hostTweaks.urls!.push(...serverTweaks.urls || []);
        }
      }

      configFile += generateLocationConfig(client, host, upstreamurl, hostTweaks);
      configFile +=
        "  }\n\n";
    });
  });

  const staticBackendSettings: StaticBackendSettings = {
    listen,
    serverprolog,
    ssl_config_dir,
    acme_webroot: Tools.ensureStorageDir(acmeWebrootPath),
    tweaks
  };
  for (const backend of staticBackends)
    configFile += generateStaticBackendConfig(backend, staticBackendSettings);

  configFile += "  server { \n" + serverprolog;

  allports.forEach(port => {
    if (port.port === 443 && !port.ssl)
      return;

    configFile +=
      `    listen ${port.ipv6 ? "[::]:" : ip4bindto}${port.port}${port.ssl ? " ssl" : ""} default_server;\n`;
  });


  configFile +=
    "    ssl_certificate " + ssl_config_dir + "/ssl.crt;\n"
    + "    ssl_certificate_key " + ssl_config_dir + "/ssl.key;\n"
    + "    server_name _;\n"
    + "    return 404;\n"
    + "  }\n"
    + "}\n";

  return configFile;
}

type ChildProcessOutput = {
  e: Error | null;
  stdout: string;
  stderr: string;
};

let testcounter = 0;

/** Test a configuration with nginx -t. Throws if it's invalid */
export async function testNginxConfig(configdata: string) {
  // Write the temporary config file. Its name is unique, as RPCs, the certificate task and a separate --regenerate may
  // test a configuration at the same time
  const testpath = `${Tools.ensureStorageDir("var")}/nginx.conf.test.${process.pid}.${++testcounter}`;
  fs.writeFileSync(testpath, configdata);
  try {
    await runNginxTest(testpath);
  } finally {
    fs.rmSync(testpath, { force: true });
  }
}

async function runNginxTest(testpath: string) {

  // Run the process, catch the return code and output
  let process2!: child_process.ChildProcess;
  //FIXME don't rely on shell arg parser
  const outputPromise = new Promise<ChildProcessOutput>(resolve => process2 = child_process.exec(`${process.env.WEBHAREPROXY_NGINX} -t -c ${testpath}`, (e, stdout, stderr) => resolve({ e, stdout, stderr })));
  const process_result = await new Promise<number | NodeJS.Signals | null>(resolve => process2.on("exit", (code, signal) => resolve(code ?? signal)));
  const output = await outputPromise;

  if (process_result !== 0)
    throw new Error(`Validation error, exitcode ${process_result}:\n${output.stdout}${output.stderr}`);
}

export async function applyNginxConfig(configdata: string, saveconfig?: boolean) {
  const finalpath = Tools.getDataPath("etc/nginx.conf");
  const testpath = finalpath + ".apply_tmp";

  const configsdir = Tools.ensureStorageDir("var/applied_configs");
  const datestr = new Date().toISOString().replace(/[-:.]/g, "");
  fs.writeFileSync(configsdir + `/nginx.${datestr}.conf`, configdata);

  // Write the configuration file, and move it over the old file
  fs.writeFileSync(testpath, configdata);
  fs.renameSync(testpath, finalpath);

  /* Make nginx use the configuration. reload.sh checks whether nginx runs, and restarts it if it rejects the new
     configuration. Don't check nginx's pid file here: a reload that changes the pid file's path can delete it */
  let proc: child_process.ChildProcess;
  const outputPromise = new Promise<ChildProcessOutput>(resolve => proc = child_process.exec(`${process.env.WEBHAREPROXY_FSROOT}opt/container/reload.sh`, (e, stdout, stderr) => resolve({ e, stdout, stderr })));
  const process_result = await new Promise(resolve => proc.on("exit", resolve));
  const output = await outputPromise;

  if (process_result !== 0)
    throw new Error("Error reloading new configuration: " + output.stdout + output.stderr);
  if (output.stdout.trim())
    console.log(output.stdout.trim());

  /* At container start the nginx service waits for this marker, so nginx starts with this configuration and not with
     the one an older version left on the data volume. Set it after reload.sh, so that doesn't signal an nginx that's
     still starting */
  fs.writeFileSync(Tools.getDataPath("var/nginx-config-current"), "");

  if (saveconfig)
    await config.saveConfiguration();
}
