#!/bin/bash
if [ -z "$WEBHAREPROXY_ADMINHOSTNAME" ]; then
  echo WEBHAREPROXY_ADMINHOSTNAME not set
  exit 1
fi

if [ -z "$WEBHAREPROXY_LETSENCRYPTEMAIL" ]; then
  echo WEBHAREPROXY_LETSENCRYPTEMAIL not set
  exit 1
fi

if [ -d "/etc/letsencrypt/live/$WEBHAREPROXY_ADMINHOSTNAME" ]; then
  echo "/etc/letsencrypt/live/$WEBHAREPROXY_ADMINHOSTNAME already exists"
  exit 1
fi

# WEBHAREPROXY_CERTBOT_OPTIONS may hold several options (eg --staging), so split it into words
read -ra CERTBOT_OPTIONS <<< "$WEBHAREPROXY_CERTBOT_OPTIONS"
certbot certonly -n --webroot -w /opt/adminhost/web -d "$WEBHAREPROXY_ADMINHOSTNAME" --agree-tos --email "$WEBHAREPROXY_LETSENCRYPTEMAIL" "${CERTBOT_OPTIONS[@]}"
sv restart configserver
