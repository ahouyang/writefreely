# WriteFreely for the home server: upstream's build, packaged like the algernon/writefreely image it
# replaces (same user, paths and startup script), so the existing /data volume works unchanged.
#   docker build -f deploy/Dockerfile -t writefreely-home:<commit> .
FROM golang:1.26-alpine3.23 AS build
RUN apk -U upgrade && apk add --no-cache nodejs npm make g++ git \
    && npm install -g less less-plugin-clean-css
WORKDIR /src
COPY . .
RUN cat ossl_legacy.cnf > /etc/ssl/openssl.cnf
ENV GO111MODULE=on NODE_OPTIONS=--openssl-legacy-provider
RUN make build && make ui \
    && mkdir -p /stage \
    && cp cmd/writefreely/writefreely /stage/writefreely \
    && cp -R templates static pages keys /stage/ \
    && cp deploy/writefreely-docker.sh /stage/

FROM alpine:3.24.3
ARG WRITEFREELY_UID=5000
RUN apk -U upgrade && apk add --no-cache openssl ca-certificates \
    && adduser -D -H -h /writefreely -u "${WRITEFREELY_UID}" writefreely \
    && install -o writefreely -g writefreely -d /data
COPY --from=build --chown=writefreely:writefreely /stage /writefreely
RUN chmod +x /writefreely/writefreely /writefreely/writefreely-docker.sh
WORKDIR /writefreely
VOLUME /data
EXPOSE 8080
USER writefreely:writefreely
ENTRYPOINT ["/writefreely/writefreely-docker.sh"]
