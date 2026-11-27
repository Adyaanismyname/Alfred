#!/bin/sh
# Picks up renewed certificates and edits to sites/*.conf without restarting the container.
# Runs in the background; the image entrypoint then starts nginx in the foreground.
(
  while :; do
    sleep 6h
    nginx -t -q && nginx -s reload
  done
) &
