"use strict";

import { throwError } from "@webhare/std";
import * as fs from "fs";
import * as os from 'os';
import { join } from "path";

/** Create a folder under the data root if it doesn't exist yet, and return its path */
export function ensureStorageDir(subpath: string) {
  const path = getDataPath(subpath);
  fs.mkdirSync(path, { recursive: true });
  return path;
}

export function getLocalIPs() {
  const result: string[] = [];
  const ifaces = os.networkInterfaces();

  Object.keys(ifaces).forEach(ifname => {
    ifaces[ifname]?.forEach(iface => result.push(iface.address));
  });

  return result;
}
export function getFSPath(path = "/") {
  return join(process.env.WEBHAREPROXY_FSROOT ?? throwError("WEBHAREPROXY_FSROOT not set"), path);
}
export function getDataPath(path: string) {
  return join(process.env.WEBHAREPROXY_DATAROOT ?? throwError("WEBHAREPROXY_DATAROOT not set"), path);
}
