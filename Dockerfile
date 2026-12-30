# syntax=docker/dockerfile:1

FROM node:22-slim AS mcpbuild
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci || npm install
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
RUN npm ci --omit=dev || npm install --omit=dev

FROM python:3.11-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl xz-utils \
 && cd /tmp \
 && curl -fsSL https://nodejs.org/dist/v22.14.0/SHASUMS256.txt -o SHASUMS256.txt \
 && curl -fsSL https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz -o node-v22.14.0-linux-x64.tar.xz \
 && grep "node-v22.14.0-linux-x64.tar.xz" SHASUMS256.txt | sha256sum -c - \
 && tar -xJ -C /usr/local --strip-components=1 -f node-v22.14.0-linux-x64.tar.xz \
 && cd / \
 && rm -f /tmp/node-v22.14.0-linux-x64.tar.xz /tmp/SHASUMS256.txt \
 && apt-get purge -y curl xz-utils \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

COPY shim/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.15.0+cpu \
 && pip install --no-cache-dir -r /tmp/requirements.txt \
 && rm -f /tmp/requirements.txt

COPY --from=mcpbuild /app/dist /app/dist
COPY --from=mcpbuild /app/node_modules /app/node_modules
COPY --from=mcpbuild /app/package.json /app/package.json

COPY shim/mt_lt_shim.py /app/mt_lt_shim.py
COPY shim/entrypoint-combined.sh /app/entrypoint-combined.sh
RUN chmod +x /app/entrypoint-combined.sh

ENV ENGINE=quickmt \
    HF_HOME=/models \
    BIND=127.0.0.1 \
    LIBRETRANSLATE_URL=http://127.0.0.1:5000 \
    TRANSPORT=http \
    PORT=8787

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
  CMD node -e "Promise.all([fetch('http://127.0.0.1:8787/health'),fetch('http://127.0.0.1:5000/languages')]).then(rs=>{if(rs.some(r=>!r.ok))process.exit(1)}).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/entrypoint-combined.sh"]
