# Hosting other sites next to Alfred

Every `*.conf` file in this directory is included by nginx. Alfred's own config is in
`../templates/alfred.conf.template`; you never need to edit it to add another site.

1. Point a DNS A record for the new hostname at this VPS.
2. Get a certificate (see `docs/DEPLOYMENT.md`, "Adding another site"):
   `./infrastructure/deployment/issue-cert.sh blog.example.com you@example.com`
3. Put the other app on the shared network. In _its_ compose file:

   ```yaml
   services:
     blog:
       image: ghost:5
       networks: [edge]
   networks:
     edge: { external: true, name: edge } # created by Alfred's compose project
   ```

4. Copy `example-other-app.conf.disabled` to `blog.example.com.conf`, edit the three marked
   values, then `docker compose exec nginx nginx -t && docker compose exec nginx nginx -s reload`.

Notes

- The `edge` network contains only nginx, the API and apps you attach. It has no route to
  Postgres, Redis or the MCP server (those are on the internal `data` network).
- Because upstreams are resolved per request, a stopped site returns 502 for itself only;
  nginx and Alfred keep running.
