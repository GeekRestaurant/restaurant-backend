FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.cjs ./
RUN mkdir -p /data
EXPOSE 3001
CMD ["node", "server.cjs"]
