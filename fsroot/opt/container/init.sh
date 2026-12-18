#!/bin/bash
mkdir -p "${WEBHAREPROXY_DATAROOT}etc/ssl_config"
mkdir -p "${WEBHAREPROXY_DATAROOT}etc/nginx-http" "${WEBHAREPROXY_DATAROOT}"{var,log,cache}
chown nginx "${WEBHAREPROXY_DATAROOT}cache/"
mkdir -p /var/log/nginx/

if [ -n "$WEBHAREPROXY_ADMINHOSTNAME" ] && [ -n "$WEBHAREPROXY_LETSENCRYPTEMAIL" ] && [ ! -d /etc/letsencrypt/live/$WEBHAREPROXY_ADMINHOSTNAME ]; then
  /opt/container/try-adminhost-certbot.sh & disown
fi
