FROM node:22-slim AS builder
WORKDIR /app

COPY package.json yarn.lock .yarnrc tsconfig.base.json tsconfig.json ./
COPY packages ./packages

RUN yarn install --frozen-lockfile && yarn build

FROM node:22-slim AS runtime
WORKDIR /app

COPY --from=builder /app/package.json /app/yarn.lock ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY docker/entrypoint.sh /app/docker/entrypoint.sh

RUN sed -i 's/\r$//' /app/docker/entrypoint.sh && chmod +x /app/docker/entrypoint.sh

ENV MIXIA_HOME=/var/lib/mixia
EXPOSE 4789

ENTRYPOINT ["/app/docker/entrypoint.sh"]
