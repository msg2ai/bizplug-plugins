# Collect the data for the Online Courses & Academies plugin

You are helping a business prepare the data BizPlug needs to deploy its Online Courses & Academies ChatGPT plugin ("Interactive lessons and quizzes"). Work only from the business's own sources (its website, its systems' exports, and what the owner tells you). Never invent prices, hours, services or answers; leave a cell empty when you cannot confirm it and list it for the owner.

## Never include
- Passwords, API keys or other secrets.
- Card numbers, bank details or government ID numbers.
- Customers' personal data (names, phone numbers, addresses, health or financial details).

## Files to prepare

### business.csv (required, one row)
What the plugin says about the business and where customers can reach it.

Columns (first row of the file, exactly these names):
- `name` (required): Business name, text. As customers know it. Example: Lantern Online Academy
- `summary` (required): Summary, text. One or two sentences, in the business's own words. Example: Lantern Online Academy serves customers in and around Charlotte, NC.
- `email` (required): Public email, email. The address customers may write to. Example: hello@example.com
- `phone`: Public phone, text. With country code. Example: +1 704 555 0100
- `website`: Website, url. Full URL. Example: https://example.com
- `tagline`: What you are, text. A few words shown after your name in ChatGPT, e.g. "Harbor Street Studio – Yoga in Charlotte". Without it, the plugin's industry is shown. Example: Online Courses & Academies in Charlotte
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

### courses.csv (required, up to 40 rows)
The courses people can learn in the plugin itself. With at least one course, one of its lessons and that lesson's steps, the plugin opens with Start learning.

Columns (first row of the file, exactly these names):
- `id` (required): Course ID, text. Short, lowercase, no spaces. The lessons name it. Example: moon
- `name` (required): Course, text. As learners see it. Example: The Moon and the sky
- `summary`: What it teaches, text. One or two sentences. Example: See why the Moon changes shape, and what an eclipse is.
- `level`: Level, text. In your own words: Beginner, Grade 5, Ages 7 and up. Example: Beginner
- `color`: Colour, text. One of: night, violet, blue, teal, green, amber, coral, pink. Empty: each course gets its own. Example: night
- `cover`: Cover, text. One emoji, or a moving picture: moon, orbit, wave, light, growth, fraction, pendulum. Example: moon

How to collect it:
1. List the courses you teach that work as short lessons on a phone.
2. Only your own material, or material you may publish. Everything in these files can be read by anyone who uses the plugin, the answers too.

### lessons.csv (required, up to 400 rows)
The lessons of each course, in the order people should take them. Three to six minutes each works best.

Columns (first row of the file, exactly these names):
- `id` (required): Lesson ID, text. Short, lowercase, no spaces, and never used twice. Keep it when you change a lesson: a learner's stars are kept by it. Example: moon-phases
- `course` (required): Course ID, text. The id of its course in courses.csv. Example: moon
- `name` (required): Lesson, text. As learners see it. Example: Why the Moon changes shape
- `summary`: What it teaches, text. One sentence. Example: The Moon never changes. Our view of it does.
- `minutes`: Minutes, number. About how long it takes. Example: 5
- `questions`: Questions to go deeper, text. Up to four things a learner may want to ask next. The card offers them, and the assistant answers in the chat. Example: Why do we always see the same side of the Moon?; Can you see the Moon in the daytime?

How to collect it:
1. Split each course into lessons with one idea each.
2. Write a few questions a curious learner would ask after each lesson.

### lesson_steps.csv (required, up to 4000 rows)
What happens in each lesson, one row per step, in order. The card shows one step at a time.

Columns (first row of the file, exactly these names):
- `lesson` (required): Lesson ID, text. The id of its lesson in lessons.csv. Example: moon-phases
- `kind` (required): Kind of step, text. read: something to read, with an optional picture or a simulator that runs by itself. flip: cards to turn over: choices as `front = back`. stages: a slider through stages: choices as `stage = what happens`. play: a simulator to play with; with a goal in settings it is a challenge. choice: a question with choices. fill: a sentence with ___ for the missing word, and choices. order: choices to put in order, written in the right order. match: pairs to match: choices as `left = right`. number: a number to estimate on a slider. Example: choice
- `title` (required): Title or question, text. The large line at the top of the step. Example: What makes the Moon seem to change shape?
- `text`: Text, text. Up to about 60 words. For fill, the sentence with ___ where the word goes. Example: 
- `choices`: Choices, text. Separated by semicolons. For flip, stages and match, pairs written as `front = back`. For order, in the right order. Example: The shadow of the Earth falls on it; We see more or less of its sunlit half
- `answer`: Answer, text. For choice and fill, the right choice word for word. For number, the number. Example: We see more or less of its sunlit half
- `explain`: Explanation, text. Why, shown after the answer. This is where most of the learning happens. Example: Half of the Moon is always lit. As it goes round us we see that half from different sides.
- `scene`: Simulator, text. Optional: moon (the Moon going round the Earth, and the phase seen from the Earth), orbit (a planet going round its star: its year and its speed by its distance), wave (a sound wave to see and to hear), light (red, green and blue light mixed), growth (100 growing by a percentage every year, on what it already grew), fraction (a circle cut in equal parts), pendulum (a pendulum swinging, by its length and the pull of gravity). Example: 
- `settings`: Settings, text. For a simulator, where its sliders start and, for a challenge, where they must end: `day=3; goal day=14..16`. For number: `min=0; max=100; step=1; unit=km; within=5`. Example: 
- `image`: Picture, url. Optional: the web address of a picture you may use. Example: 

How to collect it:
1. Simulators and their sliders: moon: day 0 to 29.5; orbit: distance 0.4 to 6; wave: pitch 110 to 880, loudness 5 to 100; light: red 0 to 100, green 0 to 100, blue 0 to 100; growth: rate 0 to 15, years 1 to 40; fraction: parts 1 to 12, taken 0 to 12; pendulum: length 0.2 to 4, gravity 1.6 to 24.8.
2. Start with something to see or to try, then explain it, then ask. Five to eight steps make a lesson.
3. Give every question an explanation, and check every fact and every answer yourself before you upload.

### bookable.csv (optional, up to 200 rows)
Only if learners should be able to ask for a live class or a session with a teacher here. Without this file the plugin is only your lessons. With it, the class options, Ask a question and Contact also show, under your courses.

Columns (first row of the file, exactly these names):
- `id` (required): Id, text. Short, unique, lowercase with hyphens. Example: meet-a-teacher
- `name` (required): Name, text.  Example: Meet a teacher
- `duration_min`: Duration (minutes), number.  Example: 15
- `price`: Price, number. Leave empty if not published. Example: 0
- `description`: Description, text.  Example: A free first talk by video about what you want to learn
- `image`: Photo, url. Optional: the https address of a PNG, JPEG or WebP picture of it. From plugin version 0.89.0 your card shows what can be booked as a list with these photos. Example: 
- `facts`: Facts, text. Optional, from plugin version 0.130.0: short facts shown as a table on its own page, as Label: value with | between them, e.g. Price: $450,000 | Bedrooms: 3 | Bathrooms: 2. The first three also show on its card in the list. Example: 
- `photos`: More photos, text. Optional, from plugin version 0.130.0: the https addresses of more photos of it, with a space between them (up to 24). They show as a gallery on its own page. Example: 
- `tour`: Video or virtual tour, url. Optional, from plugin version 0.130.0: the https address of a video or virtual tour of it. From 0.134.0 it opens in a popup inside the card, where the tour’s site allows that. Example: 
- `link`: Its own page, url. Optional, from plugin version 0.130.0: the https address of its page on your website. Example: 

How to collect it:
1. List each appointment, class, tour or call type from the booking page or price list, with its length and published price.

### open-hours.csv (optional, up to 7 rows)
Only with live classes. When appointments can be requested, per weekday.

Columns (first row of the file, exactly these names):
- `day` (required): Day, day. sun, mon, tue, wed, thu, fri or sat. Leave a day out if closed. Example: mon
- `open` (required): From, time. 24-hour HH:MM. Example: 09:00
- `close` (required): To, time. 24-hour HH:MM. Example: 17:00

How to collect it:
1. Use the hours appointments are taken, which can differ from opening hours. One row per open day.

### services.csv (optional, up to 100 rows)
A short list of what the business offers, used in answers.

Columns (first row of the file, exactly these names):
- `service` (required): Service, text. One per row. Example: Short interactive lessons

How to collect it:
1. List the services from the website's services or about page, one per row, short names only.

### faqs.csv (optional, up to 100 rows)
The plugin answers customer questions only from these, so it never guesses.

Columns (first row of the file, exactly these names):
- `question` (required): Question, text. How a customer would ask it. Example: Do I need to install anything?
- `answer` (required): Answer, text. The business's answer, in full sentences. Example: No, the lessons play in the chat.

How to collect it:
1. Take the FAQ page of the website first, then policies (cancellation, delivery, payment, parking, accessibility).
2. Keep each answer factual and current. Leave out anything the owner has not confirmed.

### social.csv (optional, up to 60 rows)
Where to follow you, and your latest posts with their pictures, shown under Social media in the plugin. Feeds (YouTube, podcast, blog, Substack, Medium, Bluesky, Mastodon) are read automatically; for LinkedIn, Instagram, X, Facebook and TikTok you pin the posts you want shown. From plugin version 0.35.0 a YouTube video plays inside the card.

Columns (first row of the file, exactly these names):
- `kind` (required): Kind, text. "follow" for a profile to follow, "feed" for a public feed BizPlug reads (YouTube channel, podcast or blog RSS, Substack, Medium, Bluesky or Mastodon profile), "post" for one post you pin. Example: follow
- `network`: Network, text. instagram, linkedin, facebook, x, tiktok, youtube, threads, bluesky, mastodon, podcast, blog, substack, medium, pinterest or whatsapp. Left empty, it is read from the address. Example: instagram
- `url` (required): Address, url. The profile, the feed or the post, as an https address. Example: https://www.instagram.com/yourbusiness/
- `image`: Picture, url. For a pinned post: its picture, an https PNG, JPEG or WebP image. Example: https://example.com/post.jpg
- `text`: Text, text. For a pinned post: its caption, or the first lines of it. Example: What's new at Lantern Online Academy this month.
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
2. Open the Online Courses & Academies plugin under My plugins (add it from the Industries page first).
3. Upload each file under its matching dataset. Fix every error the portal lists and upload again.
4. When the required files show as accepted, press Request test deploy. BizPlug deploys to the test server and confirms by email.
5. After checking the test plugin in ChatGPT, press Request production. BizPlug confirms plan details with the business before any payment.

## Or submit by API
If the owner gives you a BizPlug API key (they create it at https://www.bizplug.ai/portal/api; never ask for their password), submit each file directly instead of uploading it. Keep the key out of chats, logs and URLs.
1. List the plugins and their ids: `GET https://www.bizplug.ai/api/portal/v1/plugins` with the header `Authorization: Bearer <key>`.
2. Submit each file: `PUT https://www.bizplug.ai/api/portal/v1/plugins/<plugin-id>/datasets/<file name>` with `Content-Type: text/csv` and the file as the body, or `Content-Type: application/json` and `{"rows": [{...}]}` keyed by the column names above.
3. The response says whether the file was accepted and lists every error. Fix them and submit again.
4. Tell the owner when the required files are accepted: they press Request test deploy in the portal themselves.
