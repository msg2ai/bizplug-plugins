# Collect the data for the Jewelry & Luxury Watches plugin

You are helping a business prepare the data BizPlug needs to deploy its Jewelry & Luxury Watches ChatGPT plugin ("Private viewings for diamonds, jewelry and watches"). Work only from the business's own sources (its website, its systems' exports, and what the owner tells you). Never invent prices, hours, services or answers; leave a cell empty when you cannot confirm it and list it for the owner.

## Never include
- Passwords, API keys or other secrets.
- Card numbers, bank details or government ID numbers.
- Customers' personal data (names, phone numbers, addresses, health or financial details).
- The plugin's own rule: Never say a watch, diamond or piece of jewelry will gain or hold its value, and never call it an investment; past prices are history, not a forecast.

## Files to prepare

### business.csv (required, one row)
What the plugin says about the business and where customers can reach it.

Columns (first row of the file, exactly these names):
- `name` (required): Business name, text. As customers know it. Example: Maison Verane
- `summary` (required): Summary, text. One or two sentences, in the business's own words. Example: Maison Verane serves customers in and around Charlotte, NC.
- `email` (required): Public email, email. The address customers may write to. Example: hello@example.com
- `phone`: Public phone, text. With country code. Example: +1 704 555 0100
- `website`: Website, url. Full URL. Example: https://example.com
- `tagline`: What you are, text. A few words shown after your name in ChatGPT, e.g. "Harbor Street Studio – Yoga in Charlotte". Without it, the plugin's industry is shown. Example: Jewelry & Luxury Watches in Charlotte
- `logo`: Logo URL, url. Your own logo as an https image, square if you have one. Shown next to your plugin in the BizPlug portal, and as its icon in ChatGPT. Example: https://example.com/logo.png
- `wordmark`: Wide logo URL, url. Optional: your logo with your name, wider than it is tall, as an https PNG, JPEG or WebP image. From plugin version 0.25.0 it heads your card in ChatGPT and Claude; without it the card shows the logo above. Example: https://example.com/logo-wide.png
- `address`: Address, text. Street address, if customers visit. Example: 123 Main St, Charlotte, NC 28202
- `city`: City, text.  Example: Charlotte
- `region`: State or country, text.  Example: NC
- `hours`: Opening hours, text. As shown to customers. Example: Mon-Fri 09:00-17:00; Sat 10:00-14:00
- `currency`: Currency, text. ISO code for the prices in the other files. Example: USD
- `notify_email`: Requests go to, email. The team inbox that should receive requests from ChatGPT (not shown to customers). Example: orders@example.com

How to collect it:
1. Copy the name, summary, phone, email, website and address exactly as they appear on the business's website or Google Business Profile.
2. Write the summary in the business's own words (one or two sentences). Do not add claims the business does not make.
3. Ask the owner which inbox should receive requests from ChatGPT and put it in notify_email.

### bookable.csv (required, up to 200 rows)
The appointment types customers can request.

Columns (first row of the file, exactly these names):
- `id` (required): Id, text. Short, unique, lowercase with hyphens. Example: diamond-viewing-with-a-specialist
- `name` (required): Name, text.  Example: Diamond viewing with a specialist
- `duration_min`: Duration (minutes), number.  Example: 60
- `price`: Price, number. Leave empty if not published. Example: 
- `description`: Description, text.  Example: 
- `image`: Photo, url. Optional: the https address of a PNG, JPEG or WebP picture of it. From plugin version 0.89.0 your card shows what can be booked as a list with these photos. Example: 
- `facts`: Facts, text. Optional, from plugin version 0.130.0: short facts shown as a table on its own page, as Label: value with | between them, e.g. Price: $450,000 | Bedrooms: 3 | Bathrooms: 2. The first three also show on its card in the list. Example: 
- `photos`: More photos, text. Optional, from plugin version 0.130.0: the https addresses of more photos of it, with a space between them (up to 24). They show as a gallery on its own page. Example: 
- `tour`: Video or virtual tour, url. Optional, from plugin version 0.130.0: the https address of a video or virtual tour of it. From 0.134.0 it opens in a popup inside the card, where the tour’s site allows that. Example: 
- `link`: Its own page, url. Optional, from plugin version 0.130.0: the https address of its page on your website. Example: 

How to collect it:
1. List each appointment, class, tour or call type from the booking page or price list, with its length and published price.

### open-hours.csv (required, up to 7 rows)
When appointments can be requested, per weekday.

Columns (first row of the file, exactly these names):
- `day` (required): Day, day. sun, mon, tue, wed, thu, fri or sat. Leave a day out if closed. Example: mon
- `open` (required): From, time. 24-hour HH:MM. Example: 09:00
- `close` (required): To, time. 24-hour HH:MM. Example: 17:00

How to collect it:
1. Use the hours appointments are taken, which can differ from opening hours. One row per open day.

### services.csv (optional, up to 100 rows)
A short list of what the business offers, used in answers.

Columns (first row of the file, exactly these names):
- `service` (required): Service, text. One per row. Example: Private viewings for diamonds, jewelry and watches

How to collect it:
1. List the services from the website's services or about page, one per row, short names only.

### faqs.csv (optional, up to 100 rows)
The plugin answers customer questions only from these, so it never guesses.

Columns (first row of the file, exactly these names):
- `question` (required): Question, text. How a customer would ask it. Example: What are your opening hours?
- `answer` (required): Answer, text. The business's answer, in full sentences. Example: Monday to Saturday, 9am to 6pm.

How to collect it:
1. Take the FAQ page of the website first, then policies (cancellation, delivery, payment, parking, accessibility).
2. Keep each answer factual and current. Leave out anything the owner has not confirmed.

### diamonds.csv (optional, up to 500 rows)
The store's loose diamonds, with shape, carat, color, clarity, cut, fluorescence, origin and the laboratory report. One row per diamond; people search them in the plugin.

Columns (first row of the file, exactly these names):
- `name` (required): Diamond, text.  Example: 1.51 ct oval, F VS1
- `shape`: Shape, text. Use the same words for the same value: people filter by it. Example: Oval
- `origin`: Origin, text. Use the same words for the same value: people filter by it. Example: Natural
- `carat`: Carat, number.  Example: 1.51
- `color`: Color, text.  Example: F
- `clarity`: Clarity, text.  Example: VS1
- `cut`: Cut or finish, text.  Example: Excellent polish and symmetry
- `fluorescence`: Fluorescence, text.  Example: Faint
- `price`: Price, number.  Example: 14800
- `about`: About it, text. A few sentences. Example: A slender oval, 9.0 by 6.5 mm, with a laboratory report.
- `photo`: Photo, url. An https image address (PNG, JPEG or WebP). Example: https://www.example.com/diamonds/oval-151.jpg
- `report`: Laboratory report, url. A full https address. Example: https://www.example.com/reports/oval-151

How to collect it:
1. List each diamond you publish, one per row, with the columns above.
2. Only what you would publish on your own website: nothing about a person that they did not agree to share.

### jewelry.csv (optional, up to 500 rows)
Rings, necklaces, earrings and bracelets the store has, with metal, stones and price. One row per piece; people search them in the plugin.

Columns (first row of the file, exactly these names):
- `name` (required): Piece, text.  Example: Aurelie solitaire ring
- `kind`: Kind, text. Use the same words for the same value: people filter by it. Example: Ring
- `metal`: Metal, text. Use the same words for the same value: people filter by it. Example: Platinum
- `stones`: Stones, text.  Example: 0.90 ct natural round diamond
- `price`: Price, number.  Example: 8200
- `about`: About it, text. A few sentences. Example: A six-claw solitaire, resized free within 60 days.
- `photo`: Photo, url. An https image address (PNG, JPEG or WebP). Example: https://www.example.com/jewelry/aurelie.jpg
- `page`: Product page, url. A full https address. Example: https://www.example.com/jewelry/aurelie

How to collect it:
1. List each piece you publish, one per row, with the columns above.
2. Only what you would publish on your own website: nothing about a person that they did not agree to share.

### watches.csv (optional, up to 500 rows)
The store's new and pre-owned watches, with brand, reference, year, condition, and box and papers. One row per watch; people search them in the plugin.

Columns (first row of the file, exactly these names):
- `name` (required): Watch, text.  Example: Corvane Mariner 300
- `brand`: Brand, text. Use the same words for the same value: people filter by it. Example: Corvane
- `condition`: Condition, text. Use the same words for the same value: people filter by it. Example: Pre-owned, excellent
- `reference`: Reference, text.  Example: CM-300
- `year`: Year, text.  Example: 2019
- `set`: Box and papers, text.  Example: Box and papers
- `price`: Price, number.  Example: 9400
- `about`: About it, text. A few sentences. Example: A 41 mm steel dive watch, serviced in 2025, with a 24-month store warranty.
- `photo`: Photo, url. An https image address (PNG, JPEG or WebP). Example: https://www.example.com/watches/mariner.jpg
- `page`: Product page, url. A full https address. Example: https://www.example.com/watches/mariner

How to collect it:
1. List each watch you publish, one per row, with the columns above.
2. Only what you would publish on your own website: nothing about a person that they did not agree to share.

### social.csv (optional, up to 60 rows)
Where to follow you, and your latest posts with their pictures, shown under Social media in the plugin. Feeds (YouTube, podcast, blog, Substack, Medium, Bluesky, Mastodon) are read automatically; for LinkedIn, Instagram, X, Facebook and TikTok you pin the posts you want shown. From plugin version 0.35.0 a YouTube video plays inside the card.

Columns (first row of the file, exactly these names):
- `kind` (required): Kind, text. "follow" for a profile to follow, "feed" for a public feed BizPlug reads (YouTube channel, podcast or blog RSS, Substack, Medium, Bluesky or Mastodon profile), "post" for one post you pin. Example: follow
- `network`: Network, text. instagram, linkedin, facebook, x, tiktok, youtube, threads, bluesky, mastodon, podcast, blog, substack, medium, pinterest or whatsapp. Left empty, it is read from the address. Example: instagram
- `url` (required): Address, url. The profile, the feed or the post, as an https address. Example: https://www.instagram.com/yourbusiness/
- `image`: Picture, url. For a pinned post: its picture, an https PNG, JPEG or WebP image. Example: https://example.com/post.jpg
- `text`: Text, text. For a pinned post: its caption, or the first lines of it. Example: What's new at Maison Verane this month.
- `date`: Date, text. For a pinned post: YYYY-MM-DD. Example: 2026-11-20

How to collect it:
1. Take the profiles from the links on the business's own website (header or footer).
2. Add a feed row for a YouTube channel, a podcast or blog RSS, a Substack, Medium, Bluesky or Mastodon profile; its latest posts appear by themselves.
3. Pin a few recent posts from LinkedIn, Instagram, X, Facebook or TikTok with their own picture and text: only posts the business published.
4. A pinned post may also be one of the business's own YouTube videos (a watch, youtu.be or Shorts address): it plays inside the card, and needs no picture.

## Where the data comes from
- These files are how a plugin gets its data. Information kept in another system (a booking tool, a shop, a database) is exported from it into these files; BizPlug keeps a copy and serves that copy.
- Never ask for, enter or store a password, an API key or a database key for any of the business's systems. If the owner wants its plugin to read a system directly, tell them to ask the BizPlug team from the Data tab of their plugin.

## Pictures
- A column that takes a picture (a logo, a photo) takes its https address, never a file.
- When the business has a picture only as a file, BizPlug stores it and gives its address. In the portal: the plugin's Look tab, under "7. Your photos". With the BizPlug CLI: `bizplug photos <plugin> --upload <file>` (`npm i -g @bizplug/cli@latest` first: older versions do not have it). With an API key: `POST https://www.bizplug.ai/api/portal/v1/plugins/<plugin-id>/photos` with the picture's bytes as the body. PNG, JPEG or WebP, up to 4 MB each. An uploaded picture is public by its address.
- Never copy a picture's address from a social network: those addresses stop working after a while. Never put the business's pictures in a GitHub repository or on a free image host to get an address.
- Only pictures the business owns.

## Format
- UTF-8 CSV with a header row; comma separated; quote cells that contain commas, quotes or line breaks.
- Numbers without currency signs or thousands separators (4.75, not $4.75).
- Dates as YYYY-MM-DD, times as 24-hour HH:MM.

## Submit
1. The business owner signs in to the BizPlug client portal: https://www.bizplug.ai/portal. Do not sign in on their behalf.
2. Open the Jewelry & Luxury Watches plugin under My plugins (add it from the Industries page first).
3. Upload each file under its matching dataset. Fix every error the portal lists and upload again.
4. When the required files show as accepted, press Request test deploy. BizPlug deploys to the test server and confirms by email.
5. After checking the test plugin in ChatGPT, press Request production. BizPlug confirms plan details with the business before any payment.

## Or submit by API
If the owner gives you a BizPlug API key (they create it at https://www.bizplug.ai/portal/api; never ask for their password), submit each file directly instead of uploading it. Keep the key out of chats, logs and URLs.
1. List the plugins and their ids: `GET https://www.bizplug.ai/api/portal/v1/plugins` with the header `Authorization: Bearer <key>`.
2. Submit each file: `PUT https://www.bizplug.ai/api/portal/v1/plugins/<plugin-id>/datasets/<file name>` with `Content-Type: text/csv` and the file as the body, or `Content-Type: application/json` and `{"rows": [{...}]}` keyed by the column names above.
3. The response says whether the file was accepted and lists every error. Fix them and submit again.
4. Tell the owner when the required files are accepted: they press Request test deploy in the portal themselves.
