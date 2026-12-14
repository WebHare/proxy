# Static backends

Besides the WebHare servers that register themselves, the proxy can forward a hostname to a backend that isn't a
WebHare, eg a monitoring web interface. The backend then shares the proxy's IP address and ports 80 and 443.

Each backend is a file `/data/etc/static-backends/<name>.yml`:

```yaml
hostname: icinga.example.com
upstream: http://127.0.0.1:18080
```

- `hostname`: the public hostname, lowercase, without wildcards
- `upstream`: where to forward requests to, an `http:` or `https:` URL with an IP address and no path. Hostnames are
  not supported: nginx resolves them when it loads its configuration and doesn't start at all if that fails

The name of the file doesn't matter, but only files ending in `.yml` are read. JSON is valid YAML, so
`{"hostname": "icinga.example.com", "upstream": "http://127.0.0.1:18080"}` works too.

After adding, changing or removing a file, run `/opt/webhare-nginx-proxy/src/nginx-proxy.ts --regenerate` to apply
the changes. It refuses the configuration, and leaves the running configuration alone, if a file is invalid, if two
files use the same hostname, or if the hostname is the admin hostname or registered by a WebHare. Fix or remove the
file in that case: until then, the configserver leaves that backend out (and logs why) whenever it updates the
configuration for a WebHare.

A WebHare that tries to register the hostname of a static backend is refused.

## What the proxy does for a static backend

- Plain HTTP only answers Let's Encrypt (ACME) challenges and redirects everything else to HTTPS, so credentials for
  the backend never go over plain HTTP
- HTTPS forwards everything to the upstream with the `Host`, `X-Forwarded-For`, `X-Forwarded-Proto` and
  `X-Forwarded-Host` headers. Authentication, such as basic authentication, is left to the backend: the
  `Authorization` and `WWW-Authenticate` headers pass through unchanged
- If `WEBHAREPROXY_LETSENCRYPTEMAIL` is set, the proxy requests a Let's Encrypt certificate for the hostname. Until it
  has one, HTTPS uses the proxy's self-signed default certificate
- URL tweaks in [tweaks.yml](tweaks.md) apply to static backends too
- WebSockets are not forwarded, and the certificate of an `https:` upstream is not verified

## Certificates

`--regenerate` requests the certificates for new static backends right away and reports the result. The configserver
retries the ones that failed every hour. Before asking Let's Encrypt, the proxy checks that `http://<hostname>/`
reaches it, so a hostname whose DNS doesn't point to the proxy yet doesn't use up Let's Encrypt's limit of failed
validations.

The certificates are stored by certbot as `/etc/letsencrypt/live/static_<hostname>/` and renewed by the same cron job
as the admin host's certificate. `WEBHAREPROXY_CERTBOT_OPTIONS` (eg `--staging`) is passed to certbot.

When a static backend's file is removed, `--regenerate` (or else the configserver within an hour) deletes its
certificate with `certbot delete`, so renewal doesn't keep failing for it. It only deletes `static_*` certificates, and
not while any static backend file is unreadable. A file that's invalid or conflicts with a WebHare keeps the certificate
for its hostname.
