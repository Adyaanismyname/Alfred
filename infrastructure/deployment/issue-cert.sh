#!/usr/bin/env bash
# Issue a Let's Encrypt certificate for a hostname served by the shared nginx.
# Works for Alfred's domain and for any other site you add (see infrastructure/nginx/sites/README.md).
#   ./infrastructure/deployment/issue-cert.sh <hostname> <contact-email>
#
# Chicken-and-egg: nginx will not start a TLS server without a certificate, and Let's Encrypt
# needs nginx running on :80 to validate. We bridge it with a short-lived self-signed cert.
set -euo pipefail
cd "$(dirname "$0")/../.."
# nginx and certbot live in the standalone override (Dokploy users never need this script).
DC="docker compose -f docker-compose.yml -f docker-compose.standalone.yml"

host="${1:?usage: $0 <hostname> <email>}"
email="${2:?usage: $0 <hostname> <email>}"
live="infrastructure/nginx/certs/live/${host}"
mkdir -p infrastructure/nginx/webroot "$live"

if [ ! -e "${live}/fullchain.pem" ]; then
  echo "Creating temporary self-signed certificate for ${host}..."
  openssl req -x509 -nodes -newkey rsa:2048 -days 1 -subj "/CN=${host}" \
    -keyout "${live}/privkey.pem" -out "${live}/fullchain.pem" 2>/dev/null
  touch "${live}/.dummy"
fi

$DC up -d nginx
sleep 3

if [ -e "${live}/.dummy" ]; then
  # Remove ONLY the temporary files we created above, so certbot can write the real lineage.
  rm -f "${live}/privkey.pem" "${live}/fullchain.pem" "${live}/.dummy"
  rmdir "${live}"   # certbot refuses to create a lineage if live/<host> already exists
fi

$DC --profile tls run --rm --entrypoint certbot certbot certonly \
  --webroot -w /var/www/certbot -d "${host}" --email "${email}" --agree-tos --no-eff-email

$DC exec nginx nginx -s reload
$DC --profile tls up -d certbot   # renewal loop
echo "Certificate for ${host} installed; renewal loop running."
