FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node server.mjs policy.mjs rules.json ./
ARG BOOKING_RELEASE
ENV BOOKING_RELEASE=$BOOKING_RELEASE
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
