#!/usr/bin/env node

import * as Server from "./server.ts";
import { currentConfig } from "./config.ts";
import { intOption, run } from "@webhare/cli";

run({
  options: {
    "port": {
      description: 'port, defaults to ' + currentConfig.portnumber,
      default: currentConfig.portnumber,
      type: intOption(),
    },
    localhostport: {
      description: 'open http localhost-only port',
      type: intOption(),
    },
  },
  flags: {
    //FIXME subcommand, not flag!
    regenerate: "regenerate configuration and exit",
  },
  async main({ opts }) {

    currentConfig.portnumber = opts.port;

    if (opts.localhostport) {
      currentConfig.localhostport = opts.localhostport;
    } else if (process.env.NGINXPROXY_LOCALHOSTPORT)
      currentConfig.localhostport = parseInt(process.env.NGINXPROXY_LOCALHOSTPORT);

    if (opts.regenerate) {
      await Server.regenerateConfiguration();
      console.log("regenerated configuration");
    } else {
      console.log("Running on port " + currentConfig.portnumber);
      try {
        await Server.run();
      } catch (e) {
        /* The RPC servers keep the process alive, so returning the error to runCli would leave us running without a
           working configuration. Exit instead, so runsv restarts us */
        console.error("[configserver] Startup failed:", e);
        process.exit(1);
      }
    }

  }
});
