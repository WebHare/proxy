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
echo "** all tests succeeded"
