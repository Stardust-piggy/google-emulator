FROM ghcr.io/puppeteer/puppeteer:23.10.0
USER root
WORKDIR /app
COPY package.json ./
ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm install --omit=dev
COPY server.js ./
EXPOSE 10000
CMD ["node", "server.js"]
