# syntax=docker/dockerfile:1

# omh-weftline: weftline core plus the merged omh Discord + scribe front-end plugin
# (omh_discord: Discord bot, weftline client, spool watcher, side runs and loopback MCP server),
# in one container.
# Build from bridge/:   docker build -f docker/Dockerfile -t omh-weftline .
#
# The weftline binary is copied from weftline's own release image (static musl); the plugin is
# the Python code in weftline/. See bridge/README.md "Install".
ARG WEFTLINE_VERSION=0.1.2

FROM ghcr.io/lumewarp/weftline:${WEFTLINE_VERSION} AS weftline

FROM python:3.12-slim-bookworm

ARG WEFTLINE_VERSION

RUN groupadd --gid 10001 --system weftline \
    && useradd --uid 10001 --gid 10001 --system --no-create-home --shell /usr/sbin/nologin weftline \
    && mkdir -p /data /etc/weftline /opt/omh \
    && chown 10001:10001 /data

COPY docker/requirements.txt /opt/omh/requirements.txt
RUN pip install --no-cache-dir --disable-pip-version-check -r /opt/omh/requirements.txt \
      "weftline-plugin @ https://github.com/lumewarp/weftline/archive/refs/tags/v${WEFTLINE_VERSION}.tar.gz#subdirectory=plugins/client"

COPY --from=weftline /usr/local/bin/weftline /usr/local/bin/weftline
COPY weftline/discord_bot.py docker/entrypoint.py /opt/omh/
COPY weftline/omh_discord/ /opt/omh/omh_discord/
COPY docker/weftline/ /etc/weftline/

ENV WEFTLINE_CONFIG=/etc/weftline/weftline.yaml \
    PYTHONPATH=/opt/omh \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /data
VOLUME ["/data"]
EXPOSE 8787

USER 10001:10001

LABEL org.opencontainers.image.source=https://github.com/andyjjrt/oh-my-herdr \
      org.opencontainers.image.description="weftline core with the oh-my-herdr bridge front-end plugin (Discord + scribe)"

ENTRYPOINT ["python", "/opt/omh/entrypoint.py"]
