#!/bin/bash
if [ "$1" == "access" ]; then
  exec tail -f "${WEBHAREPROXY_DATAROOT}log/access.log"
fi
exec tail -f "${WEBHAREPROXY_DATAROOT}log/error.log"
