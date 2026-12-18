# Changelog
## Unreleased
- Fix nginx not using new configurations after an upgrade from a version before 5.0: nginx couldn't reload from the old configuration (its paths contained `//`), and that failure was ignored, so the proxy kept running its old configuration (without the 5.1.0 `X-WH-Proxy` fix) until nginx was restarted
- At container start nginx now waits (at most a minute) for the configuration the configserver generates, instead of starting with the configuration left on the data volume
- Reloading nginx checks that it applied the new configuration and restarts nginx if it didn't. It no longer depends on nginx's pid file
- The container scripts and the logrotate configuration use the data root (`/data/`) instead of the volume path `/opt/webhare-proxy-data/` (`/data` links to it, so this changes nothing yet)

## 5.1.0
- Security: no longer pass on an `X-WH-Proxy` header sent by the client. WebHare trusts this header on its trusted port, so clients could spoof their IP address (bypassing IP-based access rules and rate limiting) and the request scheme
- Add static backends: hostnames forwarded to a backend that isn't a WebHare, configured in `/data/etc/static-backends/*.yml`. See [doc/static-backends.md](doc/static-backends.md)
- Request Let's Encrypt certificates for static backends when `WEBHAREPROXY_LETSENCRYPTEMAIL` is set
- Delete the certificates of removed static backends
- `registerProxyClient` refuses hostnames that are configured as a static backend
- Fix the admin host's certificate request when `WEBHAREPROXY_CERTBOT_OPTIONS` is set: the options were passed between `--email` and the address, so certbot refused them

## 5.0.0
- The image is now based on CentOS Stream 10 instead of AlmaLinux 10, and is built and tested with Podman instead of Docker
- Images are built by GitHub Actions and published to `ghcr.io/webhare/proxy` and Docker Hub
- The default branch was renamed from `master` to `main`: use the `:main` image tag instead of `:master`
- The admin interface was rebuilt without React and Material UI, and no longer loads fonts or images from other sites
- stunnel is no longer included in the image
- Fix a trailing comma in the `Server-Timing` header when adding the remote IP to a response without upstream timings
- Remove the `--resetconfig` option of `nginx-proxy.ts`
- Remove the `--configfolder` option of `nginx-proxy.ts`: it always uses `WEBHAREPROXY_DATAROOT`
- Remove the unused `WEBHAREPROXY_PORT_HTTP`, `WEBHAREPROXY_PORT_HTTPS` and `WEBHAREPROXY_IN_CONTAINER` variables. Use `WEBHAREPROXY_INSECUREPORT` and `WEBHAREPROXY_SECUREPORT` to remap the listen ports
- `NGINXPROXY_LOCALHOSTPORT` is no longer read: the configserver service always passes `WEBHAREPROXY_MGMT_HTTP` as the localhost port

## 4.3.0
- Disable HTTP/2 to work around CVE-2026-123007
- Install nginx from nginx.org (F5) instead of the distribution's package
- Re-enable HTTP/2

## 3.4.2
- Increase upstream accepted header sizes (to support larger wrdauth cookies)

## 3.4.0
- Fixes to range support

## 3.3.0
- Put IP info in server timing headers

## 3.2.0
- Refuse settings from a WebHare if we already received 'newer' settings for that WebHare.
  This prevents 'older' restored WebHares from overwriting the proxy configuration of the live server.

## 3.1.0 - 2021-07-06
- Fix client verification (response wasn't checked thoroughly)
- Allow /admin/rpc/ as alternative url for direct connections
- Fix CVE-2021-3449 (updates Dockerfile to ensure the fix for CVE-2021-3449 is present)

## 3.0.1 - 2021-01-12
- Support automatic certificate requests for the admin interface through LetsEncyrpt

## 3.0.0 - 2021-01-07
- Move the admin interface inside the proxy

## 2.1.0 - 2021-01-05
- Use standard DH params as recommended by internet.nl
- Increase max connections and other limits for better support for larger events

## 2.0.2 - 2020-04-18
- Disable compression of resources with an E-Tag (gzip_proxied no_etag)

## 2.0.0 - 2018-03-01
- Moved to gitlab.com. Preparing for better OS release.
