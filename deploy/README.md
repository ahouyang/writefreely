# Home server build

This fork runs "Gotham Writing Friends" on Andy's home server. `deploy/` builds an image laid out
like `algernon/writefreely` (user `writefreely` uid 5000, program in `/writefreely`, data and
`config.ini` in `/data`), whose startup script (`writefreely-docker.sh`, copied unchanged) backs up
the database and runs `writefreely db migrate` before starting.

    docker build -f deploy/Dockerfile -t writefreely-home:$(git rev-parse --short HEAD) .

Deployment (Swarm stack, rollback) is in the home-server repo, `writefreely/`.
