import * as fs from "fs";
import type { IncomingMessage, ServerResponse } from "http";
import * as http from "http";
import * as https from "https";
import * as Path from 'path';

import { currentConfig, readSavedConfiguration } from './config.ts';
import * as RPCs from './rpc.ts';
import * as Tools from "./tools.ts";
import * as RPCSupport from "./rpcsupport.ts";
import * as NginxConfig from "./nginx-config.ts";
import { deleteCertificates, findUnusedCertificates, requestMissingCertificates } from "./certificates.ts";
import { throwError } from "@webhare/std";

function handleRequest(req: http.IncomingMessage, postdata: string, res: http.ServerResponse) {
  // Handle basic authentication
  const auth = req.headers.authorization?.match(/^ *Basic +([A-Za-z0-9._~+/-]+=*) *$/i);
  const credentials = auth && Buffer.from(auth[1], "base64").toString("utf8");
  if (credentials !== `webhare:${currentConfig.secretkey}`) {
    res.statusCode = 401;
    res.setHeader('WWW-Authenticate', 'Basic realm="WebHare Proxy"');
    return res.end('Access denied');
  }

  req.url ??= "/";

  if (req.method === "POST" && req.url.match(/^\/rpc(\?.*)?$/))
    return handleRPCRequest(req, postdata, res);
  if (req.method === "POST" && req.url.match(/^\/admin\/rpc(\?.*)?$/))
    return handleRPCRequest(req, postdata, res);

  let geturl = req.url;
  if (geturl.endsWith("/"))
    geturl += "index.html";

  const filename = (geturl.match(/^\/([^?]*)(\?.*)?$/) || [])[1];
  let contenttype = "application/octet-stream";
  if (filename.endsWith(".html"))
    contenttype = "text/html;charset=utf-8";
  else if (filename.endsWith(".css"))
    contenttype = "text/css";
  else if (filename.endsWith(".js"))
    contenttype = "application/javascript";

  const path = Path.join(process.env.WEBHAREPROXY_FSROOT ?? throwError("WEBHAREPROXY_FSROOT not set"), 'opt/adminhost/web/admin/', geturl);

  try {
    const stat = fs.statSync(path);

    res.writeHead(200, {
      "Content-Type": contenttype,
      "Content-Length": stat.size,
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "Pragma": "no-cache",
      "Expires": "0"
    });

    const stream = fs.createReadStream(path);
    stream.pipe(res);
  } catch (e) {
    res.writeHead(404);
    res.end("File not found");
  }
}

function handleRPCRequest(req: IncomingMessage, jsondata: string, res: ServerResponse) {
  let decoded;
  try {
    decoded = JSON.parse(jsondata);
  } catch (e) {
    return RPCSupport.sendReply(res, { code: -32700, message: "Could not parse request" });
  }

  if (typeof decoded !== "object" || !decoded)
    return RPCSupport.sendReply(res, { code: -32600, message: "Invalid request, not an object" });

  if (typeof decoded.method !== "string")
    return RPCSupport.sendReply(res, { code: -32600, message: "Invalid request, missing method" }, null, decoded.id);
  if (!Array.isArray(decoded.params))
    return RPCSupport.sendReply(res, { code: -32600, message: "Invalid request, missing params" }, null, decoded.id);

  const method = RPCs.rpcs[decoded.method as keyof typeof RPCs.rpcs];
  if (!method)
    return RPCSupport.sendReply(res, { code: -32601, message: "No such method '" + decoded.method + "'" });

  void Promise.resolve(true)
    .then(() => (method as (...args: unknown[]) => void)(...decoded.params))
    .then(result => RPCSupport.sendReply(res, null, result, decoded.id), error => RPCSupport.sendReply(res, { code: -32604, message: error.stack }));
}

async function updateConfiguration(options?: { strict?: boolean }) {
  // Generate the config
  const configfile = NginxConfig.generateNginxConfig(undefined, options);

  // Test that generated config file
  await NginxConfig.testNginxConfig(configfile);

  await NginxConfig.applyNginxConfig(configfile);
  console.log("Nginx configuration updated");
}

export async function regenerateConfiguration() {
  await readSavedConfiguration();
  await updateConfiguration({ strict: true });

  // Request certificates for new static backends right away, so whoever regenerates sees whether that worked
  const obtained = await requestMissingCertificates(NginxConfig.getConfiguredStaticBackends());

  const unused = findUnusedCertificates();
  if (obtained || unused.length) {
    /* Use the new certificates, and make sure the applied configuration was generated after findUnusedCertificates, so
       it doesn't refer to the certificates we're about to delete. certbot may have taken minutes, in which WebHares may
       have registered through the configserver, so reread their configuration */
    await readSavedConfiguration();
    await updateConfiguration({ strict: true });
  }
  await deleteCertificates(unused);
}

let certificateTaskRunning = false;

/** Request the certificates for static backends that failed or were added without the configserver, and delete the
    certificates of removed static backends */
async function runCertificateTask() {
  if (certificateTaskRunning)
    return;

  certificateTaskRunning = true;
  try {
    const obtained = await requestMissingCertificates(NginxConfig.getConfiguredStaticBackends());

    /* A static backend file may have been removed without --regenerate, so the applied configuration may still refer to
       its certificate. Update the configuration before deleting the certificate, or the next reload would fail */
    const unused = findUnusedCertificates();
    if (obtained || unused.length)
      await updateConfiguration();
    await deleteCertificates(unused);
  } catch (e) {
    console.error("[configserver] Updating certificates failed:", e);
  } finally {
    certificateTaskRunning = false;
  }
}

/// Starts the RPC server, starts handling incoming RPCs
async function startServer() {
  const ssl_config_dir = Tools.ensureStorageDir("etc/ssl_config");
  let keyfile = "", certfile = "";

  try {
    keyfile = fs.readFileSync(ssl_config_dir + "/ssl.key").toString() || "";
    certfile = fs.readFileSync(ssl_config_dir + "/ssl.crt").toString() || "";
  } catch (ignore) {

  }

  const servercallback = (request: IncomingMessage, response: ServerResponse) => {
    let data = "";
    request.on("data", bytes => data += bytes);
    request.on("end", () => handleRequest(request, data, response));
  };


  if (keyfile && certfile) {
    const server_config =
    {
      key: keyfile,
      cert: certfile
    };

    const server = https.createServer(server_config, servercallback);
    server.listen(currentConfig.portnumber);
    console.log(`[configserver] Listening for requests on secure port ${currentConfig.portnumber}`);
  } else {
    console.error(`[configserver] Not starting secure server on port ${currentConfig.portnumber} as we don't have keys for it in ${ssl_config_dir}`);
  }

  if (currentConfig.localhostport) {
    const localhostserver = http.createServer(servercallback);
    localhostserver.listen(currentConfig.localhostport, '127.0.0.1');
    console.log(`[configserver] Listening for requests on insecure localhost port ${currentConfig.localhostport}`);
  }

  console.log("[configserver] Regenerate nginx configuration");
  await updateConfiguration();
}

export async function run() {
  console.log("[configserver] run");
  await readSavedConfiguration();
  console.log("[configserver] startServer");
  await startServer();

  // The first run waits a minute: at container startup nginx may not be running yet, so the probe would fail
  setTimeout(() => void runCertificateTask(), 60 * 1000);
  setInterval(() => void runCertificateTask(), 60 * 60 * 1000);
}
