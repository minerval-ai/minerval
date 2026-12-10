#!/usr/bin/env bash
# Sets up a machine of its own for a private Minerval's eval sessions
# (deploy/eval-sessions-remote.yml; docs/self-hosting.md, "Eval sessions").
# Run it as root on that machine, once, after Docker Engine is installed
# from Docker's own packages (it runs under systemd as docker.service):
#
#   sudo bash session-machine.sh --listen <this machine's private address> \
#        --gateway <the deployment machine's private address>
#
# What it does:
#   - Docker's API on <listen>:2376, over TLS, each side proving itself with
#     a certificate from a CA made here. The CA's key is deleted once the
#     two certificates are signed, so no other certificate is ever valid.
#   - minerval_eval, an internal network: sessions' containers run on it and
#     have no route out.
#   - eval-relay, a container on that network and on one with a route out,
#     forwarding port 8790 to <gateway>:8790 and to nothing else.
#   - The session image, built from the repository.
#   - The worker's certificates, written to --out (/root/minerval-eval-client
#     unless given) for you to copy to the deployment machine's
#     deploy/eval-docker/. Copy them over a channel you trust, then delete
#     them here: client-key.pem is the key to this machine's Docker.
#
# The machine holds nothing else of the deployment's: no key, no settings,
# and no route to its database. Let it reach the deployment machine on 8790
# alone, and let only the deployment machine reach it on 2376.
set -euo pipefail

LISTEN="" GATEWAY="" OUT=/root/minerval-eval-client
REPO=https://github.com/minerval-ai/minerval.git REF=main GATEWAY_PORT=8790
while [ $# -gt 0 ]; do
  case "$1" in
    --listen) LISTEN="$2"; shift 2 ;;
    --gateway) GATEWAY="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --gateway-port) GATEWAY_PORT="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ -z "$LISTEN" ] || [ -z "$GATEWAY" ]; then
  echo "Give --listen (this machine's private address) and --gateway (the deployment machine's)." >&2
  exit 2
fi
[ "$(id -u)" = 0 ] || { echo "Run it as root." >&2; exit 2; }
command -v docker >/dev/null || { echo "Install Docker Engine first (docs.docker.com/engine/install)." >&2; exit 2; }
for c in openssl git; do command -v $c >/dev/null || { echo "$c is needed." >&2; exit 2; }; done

# --- TLS for Docker's API -----------------------------------------------------
TLS=/etc/docker/tls
install -d -m 700 "$TLS"
cd "$TLS"
if [ -f server-cert.pem ]; then
  echo "Certificates already exist in $TLS; leaving them. Remove the directory to make new ones."
else
  openssl ecparam -genkey -name prime256v1 -out ca-key.pem
  openssl req -x509 -new -key ca-key.pem -days 3650 -subj /CN=minerval-eval-docker-ca -out ca.pem
  openssl ecparam -genkey -name prime256v1 -out server-key.pem
  openssl req -new -key server-key.pem -subj "/CN=$LISTEN" -out server.csr
  printf 'subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\n' "$LISTEN" > server.ext
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -days 3650 -extfile server.ext -out server-cert.pem
  openssl ecparam -genkey -name prime256v1 -out client-key.pem
  openssl req -new -key client-key.pem -subj /CN=minerval-eval-worker -out client.csr
  printf 'extendedKeyUsage=clientAuth\n' > client.ext
  openssl x509 -req -in client.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -days 3650 -extfile client.ext -out client-cert.pem
  rm -f ca-key.pem ./*.csr ./*.ext ca.srl
  install -d -m 700 "$OUT"
  # The names the Docker command line looks for in DOCKER_CERT_PATH.
  install -m 644 ca.pem "$OUT/ca.pem"
  install -m 644 client-cert.pem "$OUT/cert.pem"
  install -m 600 client-key.pem "$OUT/key.pem"
  rm -f client-key.pem client-cert.pem
fi

install -d /etc/systemd/system/docker.service.d
cat > /etc/systemd/system/docker.service.d/minerval-eval-tls.conf <<EOF
[Service]
ExecStart=
ExecStart=/usr/bin/dockerd -H fd:// -H tcp://$LISTEN:2376 --tlsverify --tlscacert=$TLS/ca.pem --tlscert=$TLS/server-cert.pem --tlskey=$TLS/server-key.pem --containerd=/run/containerd/containerd.sock
EOF
systemctl daemon-reload
systemctl restart docker

# --- The sessions' network and the relay ---------------------------------------
docker network inspect minerval_eval >/dev/null 2>&1 || docker network create --internal minerval_eval
docker network inspect minerval_eval_out >/dev/null 2>&1 || docker network create minerval_eval_out
docker build -q -t minerval-eval-relay - <<'EOF'
FROM alpine:3.22
RUN apk add --no-cache socat
USER nobody
EOF
docker rm -f eval-relay >/dev/null 2>&1 || true
docker run -d --name eval-relay --restart always --network minerval_eval_out --read-only --cap-drop ALL \
  minerval-eval-relay socat "TCP-LISTEN:$GATEWAY_PORT,fork,reuseaddr" "TCP:$GATEWAY:$GATEWAY_PORT" >/dev/null
docker network connect minerval_eval eval-relay

# --- The session image ----------------------------------------------------------
SRC=/opt/minerval-eval-session-src
rm -rf "$SRC"
git clone -q --depth 1 --branch "$REF" "$REPO" "$SRC"
docker build -q -t minerval-eval-session:latest "$SRC/eval-session"

echo
echo "Done. Docker listens on $LISTEN:2376; sessions reach $GATEWAY:$GATEWAY_PORT through eval-relay."
[ -f "$OUT/key.pem" ] && echo "Copy $OUT/{ca,cert,key}.pem to the deployment machine's deploy/eval-docker/, then delete $OUT."
echo "To rebuild the session image after an update, run this again: it keeps the certificates."
