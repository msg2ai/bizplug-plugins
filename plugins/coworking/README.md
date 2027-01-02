# BizPlug Coworking & Offices

Version 0.212.0. Desk and office availability and rates for coworking & offices businesses.

- Main function: Desk and office availability and rates
- MCP server URL: `https://mcp.bizplug.ai/plugin/coworking` (streamable HTTP, no sign-in)
- A business's own plugin: `https://mcp.bizplug.ai/plugin/coworking/<business>`
- About this plugin: https://www.bizplug.ai/industries/coworking

## What a customer can do

- **Desks, rooms and rates**: See which desks, rooms and offices are free for your days, with the rate and total.
- **Request a space**: Ask to book a desk, room or office. The space confirms it; nothing is held or charged here.
- **Book a tour**: Ask to see a location, when the business has published its locations: choose the location and a day. The business confirms the tour.
- **Day pass**: Ask for a day pass at a location that sells one, with the published rate. The business confirms it; nothing is paid here.
- **Ask a question**: Answers from the business's own information: memberships, amenities and tour requests.
- **Booking status**: Check a booking request with its reference.
- **Members**: The member businesses here, when the business has published its member list: find one by name, kind of business, or what you need or offer, and contact it directly.
- **Forms**: The business's own forms, such as an application, a registration or a survey, opened with what you already said filled in.
- **Social media**: The latest posts from the business's social media, with their pictures, and where to follow it.
- **Our plugins**: The business's other plugins, each with what it does and a button that opens its page.
- **Plugins on BizPlug**: The plugins of the businesses listed in BizPlug's business directory: search them or pick an industry, and open one's page.
- **Contact the business**: Phone, email, website and opening hours.

## Tools

| Tool | What it does |
| --- | --- |
| `show_menu` | Return this plugin's menu: what the customer can do here, each with a short title, a one-line description and a question to try. Call it when the customer asks what this can do, asks for a menu or options, or opens without a question. ChatGPT shows the menu as a card with a button and a short form for each option; where there is no card, show the options exactly as returned (same titles, same order). Creates nothing. |
| `check_space_availability` | Check which desks, meeting rooms and offices are free for the customer's days and team size, with the published day rate and total price. Creates nothing. |
| `request_space_booking` | Send a booking request for the chosen desk, room or office and days to the coworking space. Use only once the customer has chosen a space. The space confirms; nothing is held or charged in chat. |
| `get_booking_status` | Look up the status of a booking request by its reference. |
| `get_business_info` | Answer a general question about this coworking & offices business using only its published profile: memberships, amenities and tour requests. Creates nothing. If the profile does not cover the question, say so and use get_contact. |
| `get_contact` | Return the business's published contact details and opening hours for anything the other tools cannot do. |
| `open_form` | Open one of this coworking & offices business's own forms (an application, registration, survey or intake form it published in Google Forms, Typeform, Jotform, Tally or another form tool) as a link with what the customer already said filled in. Use it when the customer wants to apply, register, sign up, give feedback or do what one of the forms is for. Nothing is submitted: the customer checks the form and submits it on the form tool's page. |
| `find_members` | Find the member businesses of this coworking & offices business, from the member list it published. Search by a name, a kind of business, or what the person needs or offers, optionally narrowed to an industry or a location; with no query it lists the members by industry. Returns each match with its description, what it is looking for, what it offers and its published contact details. Creates nothing and sends nothing. Contact is direct: the person writes or calls the member themselves, and neither the coworking business nor BizPlug introduces, forwards or vouches. Share only what the business lists for a member. |
| `write_to_member` | Draft a first message from the person to one member business, in their own words and signed with their own name, and return the member's own published ways to receive it: an email link with the draft filled in, WhatsApp on the member's number, its website. Nothing is sent: the person reads the draft and sends it themselves. Use it when the person wants to contact a member they found with find_members. Contact is direct: the person writes or calls the member themselves, and neither the coworking business nor BizPlug introduces, forwards or vouches. |
| `get_visit_options` | List this coworking & offices business's locations from what it published: where tours are given and their tour hours, and where a day pass is sold, with its rate per person per day and what it includes; optionally one location. Creates nothing and sends nothing. Use it for any question about tours, day passes or their prices. |
| `book_tour` | Ask for a tour of one of the business's published locations on a date. Use only once the customer has chosen the location and the day and wants to go ahead. Where the business takes these on WhatsApp, it returns the WhatsApp link and the exact message for the customer to send there, and sends nothing itself; otherwise it sends the request to the business with the customer's name and email and returns a reference. The business confirms the tour; nothing is booked here. Never invent a location or tour hours. |
| `request_day_pass` | Ask for a day pass at one of the business's published locations that sells one, for a date and a number of people. Use only once the customer has chosen the location and the day and wants to go ahead; for the price alone use the tours and day passes look-up. It returns the published rate times the people, or says the business confirms the price when no rate is published. Where the business takes these on WhatsApp, it returns the WhatsApp link and the exact message to send there, and sends nothing itself; otherwise it sends the request to the business with the customer's name and email and returns a reference. The business confirms; nothing is booked or paid here. Never invent a price or a location. |
| `take_survey` | Send this business's short survey to the customer's own WhatsApp number, from the business's WA Surveys account. Takes the number with its country code and consent: true, given only when the customer agreed to receive it. Use only once the customer asked for the survey and gave their own number. |
| `my_registration` | Open the customer's own registration with this business in its Ticket Tailor or Humanitix account, after a 6-digit code sent to the email they registered with, and change the name, email or phone on it. Called by the card only. |

## Changes

The versions that changed something for this plugin. A version that only brought another industry something is left out.

- **0.210.0** (30 December 2026): In full screen in ChatGPT's phone app, the card starts below the phone's status bar and ChatGPT's close button.
- **0.209.0** (30 December 2026): In full screen, tapping a month, a date or a panel no longer sends the customer back to the top of the card.
- **0.208.0** (29 December 2026): On a phone in ChatGPT, the first tap opens what was tapped and the card keeps its place in full screen.
- **0.206.0** (28 December 2026): Choose the fonts of your card: one for headings and one for text.
- **0.204.0** (27 December 2026): After a question is sent to the chat, the card says where the answer is on a phone or a computer.
- **0.202.0** (27 December 2026): Our plugins: list your other plugins in your card.
- **0.201.0** (25 December 2026): A button that sends a question to the chat shows that it was sent.
- **0.184.0** (22 December 2026): Choose which options your menu offers in ChatGPT and Claude: all of them are on, and you take out or put back any of them.
- **0.182.0** (22 December 2026): Readers add a dated event to their own calendar, and subscribe to a calendar feed of everything the business has coming up.
- **0.181.0** (22 December 2026): Market outlook can show a market as standings: its answers ranked by the market's price, with the day's move and questions to ask the chat.
- **0.178.0** (22 December 2026): A greeting or a broad request such as "share details" is meant to open your menu, not a page of text.
- **0.176.0** (22 December 2026): The card stays on the screen the customer is on.
- **0.175.0** (21 December 2026): With the Showcase or Hotel layout, your footer shows once in full screen, not twice.
- **0.174.0** (21 December 2026): Every event under News & events has an Ask more button that asks ChatGPT or Claude about it in the chat.
- **0.173.0** (21 December 2026): A tapped tab opens at once with its title and a loading line, and switching tabs in ChatGPT no longer flashes the screen before it.
- **0.170.0** (20 December 2026): What your card shows while it waits for an answer now stands out over photos.
- **0.169.0** (20 December 2026): Full screen on a phone: the end of your card is no longer hidden under ChatGPT's message box, and it scrolls by a swipe.
- **0.168.0** (20 December 2026): Full screen on a phone: your card scrolls in full screen, and opens in full screen in ChatGPT's Android app too.
- **0.167.0** (20 December 2026): On a phone in ChatGPT your card opens in full screen, and ChatGPT's answers show over it.
- **0.166.0** (20 December 2026): Choose what your card shows while it is working: nine in-progress indicators, in your card's colours.
- **0.165.0** (20 December 2026): A tap on the banner at the top of every screen takes your customers back to your front page.
- **0.164.0** (20 December 2026): Your banner can stay at the top of every screen of your card, not only above its menu.
- **0.163.0** (20 December 2026): Games: the card can play real 3D games, with light, shadows and models.
- **0.162.0** (20 December 2026): Newsletter brief: your latest issues as photo stories, with a pick for each kind of reader, a reading list built by swiping and your next deadline counted down.
- **0.161.0** (20 December 2026): A tap on one of your services, where your card tells about your business, asks about that service in the chat.
- **0.148.0** (16 December 2026): Market outlook shows the source's logo and links to each market's page there.
- **0.147.0** (16 December 2026): Scrolling icons and a presentation on your card's menu: turn your buttons or your partners' logos into a moving row, and upload a PDF to show as slides on the full screen.
- **0.145.0** (16 December 2026): Watch and listen plays live streams, and videos from Vimeo, Mux and your own address, next to YouTube.
- **0.143.0** (16 December 2026): A Market outlook activity: your card can show what prediction markets expect on up to 4 questions you choose.
- **0.141.0** (16 December 2026): In full screen, each new screen of the card opens at its top.
- **0.140.0** (15 December 2026): Activities and games you turn on later open from the card's menu in ChatGPT and Claude without adding the plugin again.
- **0.139.0** (15 December 2026): Games: GamezPlug's game kit in the card, and Canyon Glide, a 3D flight through 45 gates.
- **0.137.0** (14 December 2026): Default Forms: change the words of the options your plugin comes with, switch off the ones you do not use, and change Make a reservation or Leave a review to fit your business.
- **0.135.0** (13 December 2026): Social media: each network to follow is a large button with its colour, its name and its address.
- **0.131.0** (13 December 2026): A request can carry what the customer asked and opened in the card, so the business knows what they care about.
- **0.127.0** (11 December 2026): Games in the card: a maze chase, a falling-crates puzzle and a space shooter, from the open-source activities kit.
- **0.125.0** (11 December 2026): Step by step has a timer: where the steps have minutes, Start runs it and ticking the last step stops it.
- **0.122.0** (11 December 2026): Activities in the card: a poll, a check with a score, your clips, a build against the clock and a list of steps.
- **0.119.0** (10 December 2026): The Traction Dashboard counts an events list's buttons, Details and the menu's buttons.
- **0.114.0** (10 December 2026): After Ask for more on an event, the card says to scroll down to the answer in the chat.
- **0.111.0** (9 December 2026): An ask bar on the Showcase and Grand Hotel layouts: a question typed under the pictures is sent to the chat.
- **0.106.0** (9 December 2026): Pictures on the booking screen: each home or room shows its own photo once a guest has chosen dates.
- **0.103.0** (8 December 2026): Events with pictures: give your events their own pictures and your events calendar becomes one scrolling list of picture cards.
- **0.101.0** (7 December 2026): Partner integrations for quotes, tours and tickets, rentals and memberships: the plugin reads the business's own system and sends requests and bookings there.
- **0.96.0** (5 December 2026): The menu has a search box: what a customer types narrows the buttons, and Ask hands the words to the assistant, which finds or fills the right thing.
- **0.94.0** (4 December 2026): The card's own words can be offered in Filipino as well, next to the 15 languages it already speaks.
- **0.93.0** (4 December 2026): Assign a form to your requests: the request option on your card opens that form, and every such request is sent with it — one form per kind, you choose.
- **0.92.0** (4 December 2026): Your own forms come up wherever a request does: the assistant sends the form that fits instead of the general request, and the request screen in your card lists your forms.
- **0.87.0** (3 December 2026): The Grand Hotel layout now styles every screen of your card, not only the menu: your guide, rooms, calendar and forms.
- **0.85.0** (3 December 2026): A picture for each button of your menu, set on the Look tab, and the Pictures layout that shows every button as its photo.
- **0.82.0** (2 December 2026): Turkish as a card language, next to the fourteen languages a card could already offer besides English.
- **0.79.0** (1 December 2026): Your plugin's tools and menu in your industry's own words: reservations for shops, tickets for parks and museums, consultations for law and tax firms, service visits for trades, and more.
- **0.76.0** (30 November 2026): The industry-wide plugins support every card language, for businesses that offer it.
- **0.75.0** (30 November 2026): Notices at the top of your card (a closing date, a new shop opening) that a customer can close, and your own footer under the menu: a line of text, links and a picture.
- **0.74.0** (30 November 2026): Your WhatsApp survey in the chat: a customer asks for it with their own number and agrees, and your WA Surveys account sends it to their WhatsApp.
- **0.71.0** (30 November 2026): Long lists page by page: a member or club list shows 15 at a time with Show more, and each can link its Instagram.
- **0.70.0** (29 November 2026): Your own tables: customers find, add, change and delete records in your Supabase or Convex database, each only their own.
- **0.67.0** (29 November 2026): Check before sending: a request is sent only after the customer has seen their details and said yes.
- **0.66.0** (28 November 2026): A question sent from the card to the chat scrolls the chat to it, and the card says the answer is below it.
- **0.53.0** (25 November 2026): Tool descriptions say only what each tool does; how to use them is in the plugin's instructions, as Claude's connector directory asks.
- **0.52.0** (25 November 2026): Every tool's title is also in its annotations, as Claude's connector directory asks.
- **0.49.0** (25 November 2026): Ask ChatGPT from the card without losing it: the question is answered in the chat, the card floats beside the answer on a computer, and the menu opens full screen.
- **0.45.0** (23 November 2026): Member, exhibitor and sponsor lists as a grid of tiles with logo, name and category.
- **0.44.0** (23 November 2026): A Featured row above the events calendar: the events you pick, as large cards to swipe through.
- **0.43.0** (23 November 2026): On a computer, an event, a member or an exhibitor opens in a panel beside its list, with its links and Ask for more.
- **0.42.0** (23 November 2026): An events calendar: events with fixed dates, month by month, with categories, search and each event's own links.
- **0.41.0** (23 November 2026): Book on WhatsApp for more than hotel nights: bookings by the day or for one date, and activities next to rooms.
- **0.40.0** (22 November 2026): Checkout for AI agents: an agent acting for a customer can take them to your own checkout, where the customer approves and pays.
- **0.39.0** (22 November 2026): More card languages: Hindi, Spanish, French, Bengali, Portuguese, Russian, Indonesian, Urdu, German, Italian and Dutch, next to Arabic, Korean and Japanese.
- **0.38.0** (22 November 2026): Card languages: the card can be switched to Arabic, Korean or Japanese, with the business's own translations of its data.
- **0.36.0** (21 November 2026): Your forms come first: when a customer wants to do what one of your forms is for, the assistant opens that form instead of sending you a request.
- **0.35.0** (21 November 2026): YouTube videos play inside the card: tap a video in Social media and it plays there, with YouTube Shorts shown upright.
- **0.34.0** (21 November 2026): Agent mode: other companies' AI agents can use your plugin without a card, and must show the customer a preview before a request is sent.
- **0.33.0** (21 November 2026): Your own forms: build short forms in the portal, and customers fill them in on your card or ask the assistant to.
- **0.32.0** (20 November 2026): Forms: your own forms in Google Forms, Microsoft Forms, Typeform, Jotform, Tally and other tools, offered at the right moment and opened with what the customer already said filled in.
- **0.31.0** (20 November 2026): Menu layouts: choose how your card's menu is organised, from the Ask bar, App and Story layouts or one from the open-source layout directory.
- **0.30.0** (20 November 2026): Social media on the card: the business's latest posts with their pictures, from its feeds and the posts it pins, and where to follow it.
- **0.29.0** (20 November 2026): The booking calendar for car rental, tickets, desks and venues, with prices that change by day.
- **0.26.0** (20 November 2026): Member details: each member's address, LinkedIn page and a More about panel, with Ask ChatGPT for more.
- **0.25.0** (20 November 2026): Showcase: the business's logo on its card, member logos, and committees, the newsletter, and news and events on their own screens.
- **0.24.0** (20 November 2026): Password sign-in: parts of a plugin that only the people on the business's own list can use, after they sign in with an email and password.
- **0.23.0** (20 November 2026): The card also shows in Claude: the menu, the forms and the results are drawn there as they are in ChatGPT.
- **0.22.0** (20 November 2026): Coworking & Offices: Book a tour and Day pass at the business's own locations, continued with the business's WhatsApp assistant when it has one.
- **0.21.0** (20 November 2026): Card banner: a business's own wide picture at the top of its card's menu. Member messages: on a member list, the card drafts a first message to a member, sent from the person's own email or WhatsApp.
- **0.20.0** (19 November 2026): Send from the account menu: a record's screen can open the customer's own mail app or WhatsApp with a text from it filled in, such as a follow-up draft.
- **0.19.0** (19 November 2026): Account menu: the account tools of a business's own server get buttons in the card, with a form or a list for each, so signed-in customers tap instead of typing.
- **0.17.0** (19 November 2026): Account tools: a business that runs its own MCP server can offer its tools in its plugin, so signed-in customers work in their own account from ChatGPT.
- **0.16.0** (19 November 2026): Customer sign-in with Clerk: a business that runs its own Clerk application can make its plugin answer only its signed-in customers or members.
- **0.15.0** (18 November 2026): Every business's plugin describes only the business to ChatGPT.
- **0.14.0** (18 November 2026): A business's plugin shows its full name in ChatGPT, the business's name with what it is, and its own logo as the plugin's icon.
- **0.13.0** (18 November 2026): A pay step in the card after a request with checkout: the total, a Pay now button to the business's own checkout page, and an I've paid button that checks the payment.
- **0.12.0** (17 November 2026): Coworking & Offices: a business can publish its member businesses, so people can find a member by name, kind of business or what they need or offer, and contact it directly.
- **0.11.0** (17 November 2026): Every tool states whether it only reads, whether its action can be taken back and whether it reaches outside the business's own data, as ChatGPT's plugin directory requires.
- **0.10.0** (17 November 2026): The plugin introduces itself to ChatGPT and other clients with a description and a website, and BizPlug's industry-wide plugins with the BizPlug logo, privacy policy, terms and support contact.
- **0.9.0** (16 November 2026): Checkout on the business's own Stripe or Checkout.com account, when it has connected one: customers pay for an order or booking right after the request, and the status check asks the provider whether it was paid.
- **0.8.0** (16 November 2026): Clear answers on how to pay: the business's own payment page when it has one, offered whenever a customer asks, and payment never taken in the chat.
- **0.7.0** (16 November 2026): The business's own buttons (WhatsApp, booking, directions, reviews, social media) on the menu card and next to availability, with presses counted for the business.
- **0.6.0** (16 November 2026): Buttons to the business's own pages, when it has saved them in the portal: a payment page after a sent request, and its booking page, directions and review page with its contact details.
- **0.5.0** (16 November 2026): A WhatsApp button to the business's own number, with its contact details and after a sent request, when the business has saved its number in the portal.
- **0.4.0** (16 November 2026): Browsing by tapping in the card: quick options on each form, search and category filters on a list, an item or option on its own screen with Back, the business's published questions and answers, and choosing the business on an industry-wide plugin.
- **0.3.0** (16 November 2026): Results show inside the card (prices, availability, open times, estimates and statuses), and a request can be sent straight from a result.
- **0.2.0** (16 November 2026): A menu card in ChatGPT, with a button and a short form for each thing a customer can do.
- **0.1.0** (15 November 2026): The plugin's tools for the industry, answers from the business's own information, and a text menu of what it can do.

A business's plugin in production stays on the version it was published with until the business upgrades it. Each publish to test runs the latest version.

## Files

- `plugin.json`: name, description, starter prompts and review test cases
- `mcp.json`: the plugin's MCP server URL
- `data/`: the datasets a business provides, with CSV templates and instructions

Generated from the BizPlug website's data files. Do not edit by hand.
