FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY src ./src
COPY migrations ./migrations

USER node

EXPOSE 8080
CMD ["node", "src/cloud-run.js"]
