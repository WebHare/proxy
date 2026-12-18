#!/bin/bash

set -eo pipefail

if [ -z "$TEST_PROXY_IMAGE" ]; then
  TEST_PROXY_IMAGE="docker.io/webhare/proxy:devbuild"  # the name proxy.sh build tags. Podman resolves the short name to localhost/ first
fi

CONTAINERNAME="testproxy$RANDOM"

if ! podman run -l webharecitype=testcontainer --rm -i --name "$CONTAINERNAME" \
  -e WEBHAREPROXY_CERTBOT_OPTIONS=--staging \
  "$TEST_PROXY_IMAGE" \
  /opt/container/launch-and-run-tests.sh ; then
    echo 'TESTS FAILED!'
    exit 1
fi

function cleanup()
{
  podman rm --force "$CONTAINERNAME" 2> /dev/null || true
  podman rm --force "$CONTAINERNAME-testscript" 2> /dev/null || true
  podman network rm "$CONTAINERNAME" 2> /dev/null || true
}

trap cleanup EXIT


cleanup
# A private network for the proxy and the test script, so they can reach each other by IP (also with rootless Podman)
podman network create "$CONTAINERNAME" > /dev/null
if ! podman create -l webharecitype=testcontainer --rm --network "$CONTAINERNAME" --name "$CONTAINERNAME" -e WEBHAREPROXY_CERTBOT_OPTIONS=--staging -e WEBHAREPROXY_ADMINHOSTNAME=admin.example.com "$TEST_PROXY_IMAGE"; then
  echo "Test failed"
  exit 1
fi

podman start "$CONTAINERNAME"
podman logs -f "$CONTAINERNAME" &

PROXYIP=$(podman inspect -f '{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$CONTAINERNAME")
export PROXYIP
if [ -z "$PROXYIP" ]; then
  echo "Could not determine the proxy's IP address"
  exit 1
fi

export PROXYKEY;
for _ in {1..60}; do
  PROXYKEY=$(podman exec "$CONTAINERNAME" /root/get-proxy-key.sh || true)
  if [ -n "$PROXYKEY" ]; then
    break
  fi
  sleep 1
done

if [ -z "$PROXYKEY" ]; then
  echo "Could not retrieve proxy key"
  exit 1
fi

function regenerate()
{
  podman exec "$CONTAINERNAME" /opt/webhare-nginx-proxy/src/nginx-proxy.ts --regenerate
}

# Write a static backend file in the proxy, contents from stdin
function store_static_backend()
{
  podman exec -i "$CONTAINERNAME" sh -c "mkdir -p /data/etc/static-backends && cat > /data/etc/static-backends/$1.yml"
}

# Static backend static.example.com forwards to the configserver's own localhost port: it requires basic authentication,
# so runtest.ts can check that the 401 and the credentials pass through the proxy
MGMTPORT=$(podman exec "$CONTAINERNAME" sh -c 'echo "$WEBHAREPROXY_MGMT_HTTP"')
printf 'hostname: static.example.com\nupstream: http://127.0.0.1:%s\n' "$MGMTPORT" | store_static_backend static
if ! REGENERATE_OUTPUT="$(regenerate 2>&1)"; then
  echo "$REGENERATE_OUTPUT"
  echo "Regenerating with static backend static.example.com failed"
  exit 1
fi
echo "$REGENERATE_OUTPUT"
# test.sh doesn't set WEBHAREPROXY_LETSENCRYPTEMAIL, so the proxy mustn't contact Let's Encrypt
if ! grep -q "Not requesting certificates for static.example.com: WEBHAREPROXY_LETSENCRYPTEMAIL is not set" <<< "$REGENERATE_OUTPUT"; then
  echo "Expected --regenerate to skip the certificate request for static.example.com"
  exit 1
fi

function static_certificate_subject()
{
  podman exec "$CONTAINERNAME" sh -c 'openssl s_client -connect 127.0.0.1:443 -servername static.example.com </dev/null 2>/dev/null | openssl x509 -noout -subject 2>/dev/null'
}

# Wait for the certificate of static.example.com to match a regular expression ('nginx -s reload' doesn't wait for it)
function wait_static_certificate()
{
  local SUBJECT
  for _ in {1..50}; do
    SUBJECT="$(static_certificate_subject || true)"
    if grep -qE "$1" <<< "$SUBJECT"; then
      return 0
    fi
    sleep .1
  done
  echo "Certificate subject for static.example.com is '$SUBJECT', expected it to match '$1'"
  return 1
}

# Without a Let's Encrypt certificate a static backend uses the self-signed default certificate, which has the
# container's hostname
DEFAULTCN="$(podman exec "$CONTAINERNAME" hostname -f)"
wait_static_certificate "CN *= *$DEFAULTCN\$"
# Store a self-signed certificate for a hostname the way certbot stores a certificate for a static backend: the files in
# archive/, the symlinks in live/ and the renewal configuration. certbot accepts it, eg for 'certbot delete'
function store_fake_certificate()
{
  podman exec -i "$CONTAINERNAME" bash -s "$1" <<'SCRIPT'
set -e
NAME="static_$1"
mkdir -p "/etc/letsencrypt/archive/$NAME" "/etc/letsencrypt/live/$NAME" /etc/letsencrypt/renewal
cd "/etc/letsencrypt/archive/$NAME"
openssl req -x509 -newkey rsa:2048 -nodes -keyout privkey1.pem -out cert1.pem -days 1 -subj "/CN=$1" 2>/dev/null
cp cert1.pem chain1.pem
cat cert1.pem chain1.pem > fullchain1.pem
for FILE in cert privkey chain fullchain; do
  ln -s "../../archive/$NAME/${FILE}1.pem" "/etc/letsencrypt/live/$NAME/$FILE.pem"
done
printf 'archive_dir = /etc/letsencrypt/archive/%s\n' "$NAME" > "/etc/letsencrypt/renewal/$NAME.conf"
for FILE in cert privkey chain fullchain; do
  printf '%s = /etc/letsencrypt/live/%s/%s.pem\n' "$FILE" "$NAME" "$FILE" >> "/etc/letsencrypt/renewal/$NAME.conf"
done
printf '\n[renewalparams]\nauthenticator = webroot\n' >> "/etc/letsencrypt/renewal/$NAME.conf"
SCRIPT
}

function has_certificate()
{
  podman exec "$CONTAINERNAME" test -f "/etc/letsencrypt/renewal/static_$1.conf"
}

# Once certbot has stored a certificate (faked here), the static backend uses it
store_fake_certificate static.example.com
regenerate
wait_static_certificate "CN *= *static.example.com\$"
podman exec "$CONTAINERNAME" sh -c 'mkdir -p /data/var/acme-webroot/.well-known/acme-challenge && echo acme-test-token > /data/var/acme-webroot/.well-known/acme-challenge/test-token'

# Invalid static backends must be refused (runtest.ts then checks that static.example.com still works)
for BADBACKEND in \
    'hostname: bad.example.com\nupstream: "http://127.0.0.1:1;evil"' \
    'hostname: bad.example.com\nupstream: "http://a;b{c}"' \
    'hostname: bad.example.com\nupstream: http://127.0.0.1:1/path' \
    'hostname: bad.example.com\nupstream: http://localhost:1' \
    'hostname: [bad' \
    'hostname: "bad;example.com"\nupstream: http://127.0.0.1:1' \
    'hostname: static.example.com\nupstream: http://127.0.0.1:1' \
    'hostname: admin.example.com\nupstream: http://127.0.0.1:1' ; do
  printf "$BADBACKEND\n" | store_static_backend bad
  if regenerate; then
    echo "Static backend was accepted but should have been refused: $BADBACKEND"
    exit 1
  fi
done

# An invalid or conflicting static backend file must not break the configserver for the WebHares: leave two in place
# and restart the configserver, then runtest.ts registers a WebHare and checks that static.example.com still works
printf 'hostname: bad.example.com\nupstream: http://127.0.0.1:1/path\n' | store_static_backend bad
printf 'hostname: admin.example.com\nupstream: http://127.0.0.1:1\n' | store_static_backend bad-admin
podman exec "$CONTAINERNAME" sv restart configserver

# The configserver's hourly certificate task skips these files too, instead of failing for all static backends
if ! CERTIFICATE_OUTPUT="$(podman exec "$CONTAINERNAME" node --no-warnings -e 'Promise.all([import("/opt/webhare-nginx-proxy/src/nginx-config.ts"), import("/opt/webhare-nginx-proxy/src/certificates.ts")]).then(async ([n, c]) => { const backends = n.getConfiguredStaticBackends(); await c.requestMissingCertificates(backends); console.log("CONFIGURED=" + backends.map(b => b.hostname).join(",")); })' 2>&1)"; then
  echo "$CERTIFICATE_OUTPUT"
  echo "Requesting certificates failed with an invalid and a conflicting static backend file in place"
  exit 1
fi
if [ "$(grep '^CONFIGURED=' <<< "$CERTIFICATE_OUTPUT" | cut -d= -f2-)" != "static.example.com" ]; then
  echo "$CERTIFICATE_OUTPUT"
  echo "Expected the certificate task to consider only static.example.com"
  exit 1
fi

# Create a Node.js container to run the test script
if ! podman create -w /tests --network "$CONTAINERNAME" --name "$CONTAINERNAME-testscript" \
    -e PROXYIP="$PROXYIP" \
    -e PROXYKEY="$PROXYKEY" \
    docker.io/library/node /tests/runtest.sh ; then
  echo "Setup node runner failed"
  exit 1
fi

TESTDIR=${BASH_SOURCE%/*}/tests/
# Copy the tests directory to the container, mounts are too impossible in a DIND scenario
if ! podman cp "$TESTDIR/" "$CONTAINERNAME-testscript:/"; then
  echo "Copy failed"
  exit 1
fi

echo "** running testscript"
podman start "$CONTAINERNAME-testscript"
podman logs -f "$CONTAINERNAME" &
EXITCODE=$(podman wait "$CONTAINERNAME-testscript")
if [ "$EXITCODE" != "0" ]; then
  podman logs "$CONTAINERNAME-testscript"
  echo "TESTS FAILED! (testscript exited with code $EXITCODE)"
  exit 1
fi
podman logs "$CONTAINERNAME-testscript"

# Removing a static backend's file removes its hostname from the configuration
function static_status()
{
  podman exec "$CONTAINERNAME" curl -s -o /dev/null -w '%{http_code}' -H 'Host: static.example.com' http://127.0.0.1/
}
if [ "$(static_status)" != "301" ]; then
  echo "Expected static.example.com to redirect to HTTPS before removing it"
  exit 1
fi
podman exec "$CONTAINERNAME" rm /data/etc/static-backends/bad.yml /data/etc/static-backends/bad-admin.yml

# A static backend for a hostname that a WebHare (test1 from runtest.ts) already registered is refused, and the WebHare
# keeps the hostname
printf 'hostname: test2.example.com\nupstream: http://127.0.0.1:1\n' | store_static_backend conflict
if regenerate; then
  echo "Static backend test2.example.com was accepted but WebHare test1 already registered it"
  exit 1
fi
podman exec "$CONTAINERNAME" rm /data/etc/static-backends/conflict.yml

# The certificate of a removed static backend is deleted, so renewal doesn't keep failing for it. But only if all static
# backend files are readable, and a file that's invalid or left out still keeps the certificate of its hostname
store_fake_certificate orphan.example.com
# Print the certificates findUnusedCertificates would delete, comma separated. Fails if it can't run
function unused_certificates()
{
  local OUTPUT
  OUTPUT="$(podman exec "$CONTAINERNAME" node --no-warnings -e 'import("/opt/webhare-nginx-proxy/src/certificates.ts").then(m => console.log("UNUSED=" + m.findUnusedCertificates().join(",")))')"
  grep '^UNUSED=' <<< "$OUTPUT" | cut -d= -f2-
}
for KEEPBACKEND in \
    'hostname: orphan.example.com\nupstream: http://127.0.0.1:1/invalid-path' \
    'hostname: Orphan.example.com\nupstream: http://127.0.0.1:1' \
    'hostname: [unreadable' ; do
  printf "$KEEPBACKEND\n" | store_static_backend orphan
  UNUSED="$(unused_certificates)"
  if [ -n "$UNUSED" ]; then
    echo "Expected no unused certificates with this static backend file, got '$UNUSED': $KEEPBACKEND"
    exit 1
  fi
done
podman exec "$CONTAINERNAME" rm /data/etc/static-backends/orphan.yml
UNUSED="$(unused_certificates)"
if [ "$UNUSED" != "static_orphan.example.com" ]; then
  echo "Expected the certificate of orphan.example.com to be unused, got '$UNUSED'"
  exit 1
fi

podman exec "$CONTAINERNAME" rm /data/etc/static-backends/static.yml
regenerate
if [ "$(static_status)" != "404" ]; then
  echo "Expected static.example.com to be gone after removing its file"
  exit 1
fi
if has_certificate static.example.com || has_certificate orphan.example.com; then
  echo "Expected --regenerate to delete the certificates of static.example.com and orphan.example.com"
  exit 1
fi

# Versions before 5.0 generated paths like /data//cache/maincache. nginx refuses to reload from such a configuration (a
# cache zone's path changed), which left proxies running their old configuration after an upgrade
NGINXSERVICE=/opt/container/services/nginx
function make_config_outdated()
{
  podman exec "$CONTAINERNAME" sed -i 's#/data/#/data//#g' /data/etc/nginx.conf
}
# Print the pid of the nginx master once it runs (the service's run script execs nginx)
function wait_nginx_master()
{
  podman exec "$CONTAINERNAME" bash -c "for _ in {1..900}; do PID=\"\$(cat $NGINXSERVICE/supervise/pid 2>/dev/null)\"; if [ -n \"\$PID\" ] && [[ \"\$(ps -o comm= -p \"\$PID\")\" == *nginx* ]]; then echo \"\$PID\"; exit 0; fi; sleep .1; done; exit 1"
}

# nginx runs an outdated configuration: reloading fails, so reload.sh must restart nginx
make_config_outdated
podman exec "$CONTAINERNAME" sv restart "$NGINXSERVICE"
OLDMASTER="$(wait_nginx_master)"
if ! REGENERATE_OUTPUT="$(regenerate 2>&1)"; then
  echo "$REGENERATE_OUTPUT"
  echo "Regenerating failed with nginx running an outdated configuration"
  exit 1
fi
if ! grep -q "nginx restarted with the new configuration" <<< "$REGENERATE_OUTPUT"; then
  echo "$REGENERATE_OUTPUT"
  echo "Expected reload.sh to restart nginx, which can't reload from the outdated configuration"
  exit 1
fi
if [ "$(wait_nginx_master)" == "$OLDMASTER" ]; then
  echo "nginx wasn't restarted"
  exit 1
fi

# At container start the configuration from the data volume is outdated: nginx must start with the configuration the
# configserver generates, so a reload doesn't need a restart. Do what a container start does: init.sh removes the marker
make_config_outdated
podman exec "$CONTAINERNAME" sv stop /opt/container/services/configserver "$NGINXSERVICE"
podman exec "$CONTAINERNAME" rm -f /data/var/nginx-config-current
podman exec "$CONTAINERNAME" sv start "$NGINXSERVICE" /opt/container/services/configserver
if ! wait_nginx_master > /dev/null; then
  echo "nginx didn't start after restarting the services"
  exit 1
fi
if podman exec "$CONTAINERNAME" grep -q '/data//' /data/etc/nginx.conf; then
  echo "nginx started before the configserver generated the configuration"
  exit 1
fi
if ! REGENERATE_OUTPUT="$(regenerate 2>&1)" || grep -q "restart" <<< "$REGENERATE_OUTPUT"; then
  echo "$REGENERATE_OUTPUT"
  echo "Expected nginx to reload the configuration without a restart"
  exit 1
fi

echo "** all tests succeeded"
