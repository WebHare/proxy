#!/bin/bash
# Make nginx use the configuration the configserver wrote. Exits non-zero if nginx doesn't run it afterwards

NGINXSERVICE="${WEBHAREPROXY_FSROOT}opt/container/services/nginx"
CONFIGFILE="${WEBHAREPROXY_DATAROOT}etc/nginx.conf"

if [ ! -f "$CONFIGFILE" ]; then
  echo "reload requested but configuration does not exist yet"
  exit 0
fi

# The nginx master is the process runsv started: the service's run script execs nginx once the configuration is there.
# Don't rely on nginx's pid file, a reload that changes the pid file's path can delete it
function get_master()
{
  local PID
  PID="$(cat "$NGINXSERVICE/supervise/pid" 2>/dev/null)"
  if [ -n "$PID" ] && [[ "$(ps -o comm= -p "$PID" 2>/dev/null)" == *nginx* ]]; then
    echo "$PID"
  fi
}

MASTER="$(get_master)"
if [ -z "$MASTER" ]; then
  echo "reload requested but nginx not running yet, it will start with the new configuration"
  exit 0
fi

if ! "${WEBHAREPROXY_NGINX}" -c "$CONFIGFILE" -t ; then
  echo "CONFIG INCORRECT!"
  exit 1
fi

# Reset emergency log file
mv "${WEBHAREPROXY_DATAROOT}/log/emerg.log" "${WEBHAREPROXY_DATAROOT}/log/emerg.log-previous" 2>/dev/null

# flush the authcache as it's convenient SV reconfigure <server> just fixes stuff
rm -rf "${WEBHAREPROXY_DATAROOT}cache/authcache"/*

# nginx starts new worker processes once it has applied the configuration. If it rejects it, it keeps running the old
# configuration and only logs why. 'nginx -t' doesn't catch everything, eg a cache zone whose path or size changed
ERRORLOG="${WEBHAREPROXY_DATAROOT}log/error.log"
ERRORLOGSIZE="$(stat -c %s "$ERRORLOG" 2>/dev/null || echo 0)"
OLDCHILDREN="$(pgrep -P "$MASTER" | sort)"
kill -HUP "$MASTER"
for _ in {1..300}; do
  if comm -13 <(echo "$OLDCHILDREN") <(pgrep -P "$MASTER" | sort) | grep -q . ; then
    exit 0
  fi
  # A rejected configuration is logged as [emerg], no need to wait any longer then
  if tail -c +$((ERRORLOGSIZE + 1)) "$ERRORLOG" 2>/dev/null | grep -q '\[emerg\]' ; then
    break
  fi
  sleep .1
done

echo "nginx did not apply the new configuration, restarting it. Last errors:"
tail -c +$((ERRORLOGSIZE + 1)) "$ERRORLOG" 2>/dev/null | grep -E '\[(emerg|alert)\]' | tail -n 3
sv restart "$NGINXSERVICE"
for _ in {1..300}; do
  NEWMASTER="$(get_master)"
  if [ -n "$NEWMASTER" ] && [ "$NEWMASTER" != "$MASTER" ]; then
    echo "nginx restarted with the new configuration"
    exit 0
  fi
  sleep .1
done

echo "nginx did not restart"
exit 1
