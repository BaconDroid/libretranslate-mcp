FROM ghcr.io/bacondroid/libretranslate-mcp:latest AS mcp

FROM python:3.11-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl xz-utils \
 && curl -fsSL https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz \
    | tar -xJ -C /usr/local --strip-components=1 \
 && apt-get purge -y curl xz-utils \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch \
 && pip install --no-cache-dir flask langdetect transformers sentencepiece sacremoses

COPY --from=mcp /app/dist /app/dist
COPY --from=mcp /app/node_modules /app/node_modules
COPY --from=mcp /app/package.json /app/package.json

COPY mt_lt_shim.py /app/mt_lt_shim.py
COPY entrypoint-combined.sh /app/entrypoint-combined.sh
RUN chmod +x /app/entrypoint-combined.sh

ENV ENGINE=opus \
    HF_HOME=/models \
    BIND=127.0.0.1 \
    LIBRETRANSLATE_URL=http://127.0.0.1:5000 \
    TRANSPORT=http \
    PORT=8787

EXPOSE 8787
ENTRYPOINT ["/app/entrypoint-combined.sh"]
