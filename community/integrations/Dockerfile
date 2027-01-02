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
COPY vacation-rentals/smoobu/package.json vacation-rentals/smoobu/
COPY vacation-rentals/smoobu/src vacation-rentals/smoobu/src
COPY vacation-rentals/beds24/package.json vacation-rentals/beds24/
COPY vacation-rentals/beds24/src vacation-rentals/beds24/src
COPY vacation-rentals/hostaway/package.json vacation-rentals/hostaway/
COPY vacation-rentals/hostaway/src vacation-rentals/hostaway/src
COPY hospitality/cloudbeds/package.json hospitality/cloudbeds/
COPY hospitality/cloudbeds/src hospitality/cloudbeds/src
COPY hospitality/channex/package.json hospitality/channex/
COPY hospitality/channex/src hospitality/channex/src
COPY vacation-rentals/ownerrez/package.json vacation-rentals/ownerrez/
COPY vacation-rentals/ownerrez/src vacation-rentals/ownerrez/src
COPY restaurants/foodics/package.json restaurants/foodics/
COPY restaurants/foodics/src restaurants/foodics/src
COPY restaurants/loyverse/package.json restaurants/loyverse/
COPY restaurants/loyverse/src restaurants/loyverse/src
COPY restaurants/clover/package.json restaurants/clover/
COPY restaurants/clover/src restaurants/clover/src
COPY restaurants/lightspeed-restaurant/package.json restaurants/lightspeed-restaurant/
COPY restaurants/lightspeed-restaurant/src restaurants/lightspeed-restaurant/src
COPY restaurants/square/package.json restaurants/square/
COPY restaurants/square/src restaurants/square/src
COPY retail/bigcommerce/package.json retail/bigcommerce/
COPY retail/bigcommerce/src retail/bigcommerce/src
COPY retail/odoo/package.json retail/odoo/
COPY retail/odoo/src retail/odoo/src
COPY restaurants/resos/package.json restaurants/resos/
COPY restaurants/resos/src restaurants/resos/src
COPY appointments/simplybook/package.json appointments/simplybook/
COPY appointments/simplybook/src appointments/simplybook/src
COPY appointments/acuity/package.json appointments/acuity/
COPY appointments/acuity/src appointments/acuity/src
COPY appointments/calendly/package.json appointments/calendly/
COPY appointments/calendly/src appointments/calendly/src
COPY appointments/zoho-bookings/package.json appointments/zoho-bookings/
COPY appointments/zoho-bookings/src appointments/zoho-bookings/src
COPY appointments/hubspot-meetings/package.json appointments/hubspot-meetings/
COPY appointments/hubspot-meetings/src appointments/hubspot-meetings/src
COPY wellness/mindbody/package.json wellness/mindbody/
COPY wellness/mindbody/src wellness/mindbody/src
COPY wellness/zenoti/package.json wellness/zenoti/
COPY wellness/zenoti/src wellness/zenoti/src
COPY wellness/boulevard/package.json wellness/boulevard/
COPY wellness/boulevard/src wellness/boulevard/src
COPY wellness/vagaro/package.json wellness/vagaro/
COPY wellness/vagaro/src wellness/vagaro/src
COPY dental/nexhealth/package.json dental/nexhealth/
COPY dental/nexhealth/src dental/nexhealth/src
COPY dental/opendental/package.json dental/opendental/
COPY dental/opendental/src dental/opendental/src
COPY dental/dentally/package.json dental/dentally/
COPY dental/dentally/src dental/dentally/src
COPY home-services/servicem8/package.json home-services/servicem8/
COPY home-services/servicem8/src home-services/servicem8/src
COPY tours-activities/rezdy/package.json tours-activities/rezdy/
COPY tours-activities/rezdy/src tours-activities/rezdy/src
COPY rentals/checkfront/package.json rentals/checkfront/
COPY rentals/checkfront/src rentals/checkfront/src
COPY associations/airtable-members/package.json associations/airtable-members/
COPY associations/airtable-members/src associations/airtable-members/src
COPY associations/google-sheets-members/package.json associations/google-sheets-members/
COPY associations/google-sheets-members/src associations/google-sheets-members/src
COPY markets/kalshi/package.json markets/kalshi/
COPY markets/kalshi/src markets/kalshi/src
COPY vacation-rentals/hostfully/package.json vacation-rentals/hostfully/
COPY vacation-rentals/hostfully/src vacation-rentals/hostfully/src
COPY hospitality/apaleo/package.json hospitality/apaleo/
COPY hospitality/apaleo/src hospitality/apaleo/src
COPY hospitality/mews/package.json hospitality/mews/
COPY hospitality/mews/src hospitality/mews/src
COPY vacation-rentals/direct-api/package.json vacation-rentals/direct-api/
COPY vacation-rentals/direct-api/src vacation-rentals/direct-api/src
COPY startup-ecosystem/pitchbook/package.json startup-ecosystem/pitchbook/
COPY startup-ecosystem/pitchbook/src startup-ecosystem/pitchbook/src
COPY server.mts ./
# Vercel sends traffic to port 80 unless PORT says otherwise.
ENV PORT=80
EXPOSE 80
CMD ["node", "server.mts"]
