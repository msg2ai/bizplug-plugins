# Every adapter in this folder in one small image, for any host that runs containers.
#
# Node runs the TypeScript sources as they are: nothing is installed and nothing is built. The image holds Node and
# the files below, and no package from a registry.
#
#   docker build -t bizplug-adapters .                                  from community/integrations
#   docker run --rm -p 8787:80 --env-file <your variables> bizplug-adapters
#   docker run ... bizplug-adapters node vacation-rentals/lodgify/src/server.ts
#                                                                       one adapter alone, at the root of its address
#
# The variables are in kit/README.md (Deploy). Only a MongoDB store needs a package, its driver:
#   docker build --build-arg MONGODB=mongodb@6 -t bizplug-adapters .
#
# The adapters write no file (unless STORE_URL names one), so the container can run as any user and read-only:
#   docker run --rm --user node --read-only -e PORT=8080 -p 8787:8080 --env-file <your variables> bizplug-adapters
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
ARG MONGODB=""
RUN if [ -n "$MONGODB" ]; then npm install --no-save --no-audit --no-fund "$MONGODB"; fi
COPY kit/package.json kit/
COPY kit/src kit/src
COPY vacation-rentals/guesty/package.json vacation-rentals/guesty/
COPY vacation-rentals/guesty/src vacation-rentals/guesty/src
COPY vacation-rentals/hospitable/package.json vacation-rentals/hospitable/
COPY vacation-rentals/hospitable/src vacation-rentals/hospitable/src
COPY vacation-rentals/lodgify/package.json vacation-rentals/lodgify/
COPY vacation-rentals/lodgify/src vacation-rentals/lodgify/src
COPY restaurants/tilby/package.json restaurants/tilby/
COPY restaurants/tilby/src restaurants/tilby/src
COPY appointments/calcom/package.json appointments/calcom/
COPY appointments/calcom/src appointments/calcom/src
COPY associations/wildapricot/package.json associations/wildapricot/
COPY associations/wildapricot/src associations/wildapricot/src
COPY home-services/jobber/package.json home-services/jobber/
COPY home-services/jobber/src home-services/jobber/src
COPY rentals/booqable/package.json rentals/booqable/
COPY rentals/booqable/src rentals/booqable/src
COPY retail/shopify/package.json retail/shopify/
COPY retail/shopify/src retail/shopify/src
COPY retail/woocommerce/package.json retail/woocommerce/
COPY retail/woocommerce/src retail/woocommerce/src
COPY tours-activities/bokun/package.json tours-activities/bokun/
COPY tours-activities/bokun/src tours-activities/bokun/src
COPY server.mts ./
# Vercel sends traffic to port 80 unless PORT says otherwise.
ENV PORT=80
EXPOSE 80
CMD ["node", "server.mts"]
