FROM node:22-alpine
WORKDIR /app
COPY . .
ENV PORT=7700
EXPOSE 7700
CMD ["node", "server.js"]
