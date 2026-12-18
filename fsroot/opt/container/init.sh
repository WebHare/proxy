#!/bin/bash
mkdir -p "${WEBHAREPROXY_DATAROOT}etc/ssl_config"
mkdir -p "${WEBHAREPROXY_DATAROOT}etc/nginx-http" "${WEBHAREPROXY_DATAROOT}"{var,log,cache}
chown nginx "${WEBHAREPROXY_DATAROOT}cache/"
# The nginx service waits for the configserver to generate the configuration for this container (see services/nginx/run)
rm -f "${WEBHAREPROXY_DATAROOT}var/nginx-config-current"
mkdir -p /var/log/nginx/

if [ -n "$WEBHAREPROXY_ADMINHOSTNAME" ] && [ -n "$WEBHAREPROXY_LETSENCRYPTEMAIL" ] && [ ! -d /etc/letsencrypt/live/$WEBHAREPROXY_ADMINHOSTNAME ]; then
  /opt/container/try-adminhost-certbot.sh & disown
fi
