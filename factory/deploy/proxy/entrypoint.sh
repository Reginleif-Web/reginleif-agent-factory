#!/usr/bin/env bash
# Wrapper of the proxy container (phase 3, package 49). The container starts as root only because the secret files (mode
# 0600, owned by the host user) cannot be read by the image's user `envoy` on Linux; this script
#  1. copies the CA certificate, the server certificate and the server key from /run/secrets into tmpfs (mode 0700, owned by
#     envoy), so Envoy reads them as itself and the key never leaves memory,
#  2. renders envoy.yaml.tmpl into tmpfs, putting the API port in place of the one word __AF_API_PORT__ and, in place of the
#     one line __AF_WORKER_PRINCIPALS__, one principal per worker identity of the allowlist secret (workers.allow: the ids
#     the CA issued and did not revoke; a certificate of any other identity is refused by the RBAC rule),
#  3. hands over to the image's own entrypoint, which drops to `envoy` and starts it (it is the only process left).
# No key is in the environment or in an argument (docs/agent-factory/deployment.md, "No password in any environment").
set -eu

dir=/run/af-proxy
template=/etc/agent-factory/envoy.yaml.tmpl
marker=__AF_API_PORT__
worker_marker=__AF_WORKER_PRINCIPALS__

umask 077

case "${AF_API_PORT:-}" in
	"" | *[!0-9]* | 0*) echo "af-proxy: AF_API_PORT must be a port number without leading zeros, got '${AF_API_PORT:-}'" >&2; exit 1 ;;
esac
if [ "$AF_API_PORT" -gt 65535 ]; then
	echo "af-proxy: AF_API_PORT $AF_API_PORT is above 65535" >&2
	exit 1
fi

for name in ca.crt server.crt server.key; do
	secret=/run/secrets/af_proxy_$(printf '%s' "$name" | tr . _)
	if [ ! -s "$secret" ]; then
		echo "af-proxy: $secret is missing or empty; make it with: npm run proxy-certs -- ca|server (docs/agent-factory/deployment.md, \"TLS proxy\")" >&2
		exit 1
	fi
	cat "$secret" > "$dir/$name"
done

allow=/run/secrets/af_proxy_workers_allow
if [ ! -f "$allow" ]; then
	echo "af-proxy: $allow is missing; make the CA with: npm run proxy-certs -- ca (or rewrite the list: npm run proxy-certs -- allowlist) (docs/agent-factory/deployment.md, \"TLS proxy\")" >&2
	exit 1
fi
# The allowlist: one worker id per line, '#' lines and blank lines ignored. An id that is not a valid worker id stops the
# start: a malformed line is never turned into an Envoy rule. An empty list is valid (nobody is accepted).
ids=""
while IFS= read -r entry || [ -n "$entry" ]; do
	entry="${entry%$'\r'}"
	case "$entry" in
		"" | "#"*) continue ;;
	esac
	bad=0
	case "$entry" in
		*[!a-z0-9-]* | -*) bad=1 ;;
	esac
	if [ "$bad" -eq 1 ] || [ "${#entry}" -gt 63 ]; then
		echo "af-proxy: $allow holds '$entry', which is not a worker id (1 to 63 characters of a-z 0-9 and -, starting with a letter or digit)" >&2
		exit 1
	fi
	ids="$ids $entry"
done < "$allow"

replaced=0
workers=0
while IFS= read -r line || [ -n "$line" ]; do
	case "$line" in
		*"$marker"*)
			line="${line%%"$marker"*}${AF_API_PORT}${line#*"$marker"}"
			replaced=$((replaced + 1))
			;;
		*"$worker_marker"*)
			indent="${line%%"$worker_marker"*}"
			workers=$((workers + 1))
			# The marker stands alone on its line after spaces; it is replaced by one principal line per identity (none for
			# an empty allowlist: the "not_id any" line before it keeps the list valid).
			case "$indent" in
				*[!\ ]*) echo "af-proxy: the worker marker in $template must stand alone on its line, after spaces only" >&2; exit 1 ;;
			esac
			if [ "$line" != "${indent}${worker_marker}" ]; then
				echo "af-proxy: the worker marker in $template must stand alone on its line, after spaces only" >&2
				exit 1
			fi
			for id in $ids; do
				printf '%s- authenticated: { principal_name: { exact: "spiffe://agent-factory/worker/%s" } }\n' "$indent" "$id"
			done
			continue
			;;
	esac
	printf '%s\n' "$line"
done < "$template" > "$dir/envoy.yaml"
if [ "$replaced" -ne 1 ]; then
	echo "af-proxy: the template $template holds the API port marker $replaced times, expected 1" >&2
	exit 1
fi
if [ "$workers" -ne 1 ]; then
	echo "af-proxy: the template $template holds the worker marker $workers times, expected 1" >&2
	exit 1
fi

chown envoy:envoy "$dir" "$dir"/ca.crt "$dir"/server.crt "$dir"/server.key "$dir"/envoy.yaml
exec /docker-entrypoint.sh envoy -c "$dir/envoy.yaml"
