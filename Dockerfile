# VidForge stock image + vf-custom layer (home-PC boost, server boost, Custom tab).
# Update: pin BASE; require the hook gate, compatibility tests, backup and live verification.
ARG BASE=afflicted9436/tayzu31t3@sha256:387e39fc0ebcdc4324d46322cc1cec7d5bf9241c8c11c44eb2bf532cee8b5338
FROM ${BASE}
USER root
ENV VF_MODS_BOOTSTRAP=1 VF_MODS_DATABASE=/data/vidforge.db
COPY . /opt/vf-custom
RUN python3 /opt/vf-custom/apply.py
RUN node /opt/vf-custom/update-tools/verify-siglip-callbacks.mjs /app/server/dist/index.mjs /app/server/dist/vf-custom/home-siglip.mjs
RUN node /opt/vf-custom/update-tools/verify-home-callbacks.mjs /app/server/dist/index.mjs /app/server/dist/vf-custom
RUN node /opt/vf-custom/update-tools/verify-home-ocr.cjs /app/server/dist/index.mjs
RUN mv /usr/local/bin/node /usr/local/bin/node.real \
 && cp /opt/vf-custom/helpers/node-heap-wrapper.sh /usr/local/bin/node \
 && chmod 755 /usr/local/bin/node /opt/vf-custom/bin/hf-ffmpeg-vps.sh \
 && chmod -R a+rX /app/server/dist/vf-custom /app/server/public /app/engines/fflow/src/core /app/render /opt/vf-custom
LABEL org.vidforge.custom.contract="vf-custom-52-20261128" \
      org.vidforge.custom.upstream-version="2026.11.27.14"
