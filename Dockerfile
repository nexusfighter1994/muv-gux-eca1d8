# VidForge stock image + vf-custom layer (home-PC boost, server boost, Custom tab).
# Update: pin BASE; require the hook gate, compatibility tests, backup and live verification.
ARG BASE=afflicted9436/tayzu31t3@sha256:065a31662def3cb98bd06d20c5aff62fc431faf231fc0e89b9a589b267cac057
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
 && cp /opt/vf-custom/bin/ffmpeg-shim.sh /usr/local/bin/ffmpeg \
 && chmod 755 /usr/local/bin/node /usr/local/bin/ffmpeg /opt/vf-custom/bin/hf-ffmpeg-vps.sh \
 && chmod -R a+rX /app/server/dist/vf-custom /app/server/public /app/engines/fflow/src/core /app/render /opt/vf-custom
LABEL org.vidforge.custom.contract="vf-custom-81-20261209" \
      org.vidforge.custom.upstream-version="2026.12.08.13"
