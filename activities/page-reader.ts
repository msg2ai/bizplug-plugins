/**
 * The page reader: what the 30-second "Build mine" challenge runs on. It reads ONE public page, the home page of
 * the website a visitor gave, and returns only what that page states about the business. Nothing is written by a
 * model and nothing is guessed: a field the page does not state is left out and listed under `missing`.
 *
 * This file is the open reference for the `page-reader` capability. BizPlug's server runs the same steps with
 * stricter network controls (the address check is repeated when the connection is made) and a small model in
 * place of `pickIndustry`. No imports besides Node's own, so it runs anywhere Node 18 or later does.
 *
 *   npx tsx activities/page-reader.ts https://www.example.com
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type PageBusiness = { name?: string; tagline?: string; summary?: string; email?: string; phone?: string; address?: string; hours?: string; logo?: string };
export type PagePreview = {
  website: string;
  business: PageBusiness;
  /** Where each value came from on the page, so a person can check it. */
  sources: Record<string, string>;
  /** The business.csv fields the page did not state. */
  missing: string[];
  colors: { main?: string };
  industry: { slug: string; name: string; main: string; alternatives: { slug: string; name: string; main: string }[] } | null;
  /** With `pages` (the 3-minute challenge): the questions and services the home page and the pages it links to state. */
  content?: PageContent;
  read_ms: number;
};
export type PageResult = { ok: true; preview: PagePreview } | { ok: false; reason: "not_https" | "private_address" | "unreachable" | "blocked_by_site" | "not_a_web_page" | "too_large" | "needs_name"; detail?: string };

export const LIMITS = { timeoutMs: 5000, redirects: 3, bytes: 2_000_000 };
export const USER_AGENT = "BizPlugPreview/1.0 (+https://www.bizplug.ai/preview; reads one page, on a visitor's request)";
const FIELDS = ["name", "tagline", "summary", "email", "phone", "address", "hours", "logo"] as const;

// ---- 1. The address: https only, a public host only ----

function privateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const a = ip.toLowerCase();
    return a === "::1" || a === "::" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe80") || a.startsWith("::ffff:");
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** The address as given, made a full https address; or why it is refused. */
export async function safeAddress(input: string): Promise<{ ok: true; url: URL } | { ok: false; reason: "not_https" | "private_address" }> {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input.trim()) ? input.trim() : "https://" + input.trim());
  } catch {
    return { ok: false, reason: "not_https" };
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return { ok: false, reason: "not_https" };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) || host === "localhost" || !host.includes(".") || /\.(local|internal|lan|home|test|invalid)$/i.test(host)) return { ok: false, reason: "private_address" };
  try {
    const found = await lookup(host, { all: true });
    if (found.some((f) => privateAddress(f.address))) return { ok: false, reason: "private_address" };
  } catch {
    // No answer from DNS here (for example behind a proxy that resolves names itself): the fetch decides.
  }
  return { ok: true, url };
}

// ---- 2. The fetch: one page, short, small, and only if the site allows it ----

async function get(url: URL, accept: string): Promise<{ status: number; type: string; text: string; url: URL } | { error: PageResult & { ok: false } }> {
  let at = url;
  for (let hop = 0; hop <= LIMITS.redirects; hop++) {
    let res: Response;
    try {
      res = await fetch(at, { redirect: "manual", signal: AbortSignal.timeout(LIMITS.timeoutMs), headers: { "user-agent": USER_AGENT, accept } });
    } catch (e) {
      return { error: { ok: false, reason: "unreachable", detail: String((e as Error).message || e).slice(0, 120) } };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      const next = await safeAddress(new URL(res.headers.get("location")!, at).toString());
      if (!next.ok) return { error: { ok: false, reason: next.reason } };
      at = next.url;
      continue;
    }
    const length = Number(res.headers.get("content-length") || 0);
    if (length > LIMITS.bytes) return { error: { ok: false, reason: "too_large" } };
    const reader = res.body?.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > LIMITS.bytes) {
        await reader.cancel();
        return { error: { ok: false, reason: "too_large" } };
      }
      parts.push(value);
    }
    return { status: res.status, type: res.headers.get("content-type") || "", text: Buffer.concat(parts).toString("utf8"), url: at };
  }
  return { error: { ok: false, reason: "unreachable", detail: "too many redirects" } };
}

/** True when robots.txt tells every robot, or BizPlug's, to stay away from the home page. */
export function robotsForbids(robots: string, path = "/"): boolean {
  let applies = false;
  let forbidden = false;
  for (const raw of robots.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "user-agent") applies = value === "*" || /bizplug/i.test(value);
    else if (applies && key === "disallow" && value && (value === "/" || (path !== "/" && path.startsWith(value)))) forbidden = true;
    else if (applies && key === "allow" && value && path.startsWith(value) && value.length > 1) forbidden = false;
  }
  return forbidden;
}

// ---- 3. Extract: only what the page itself states ----

const decode = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&(apos|#39);/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
const tidy = (s: unknown) => (typeof s === "string" ? decode(s).replace(/\s+/g, " ").trim() : "");
const attr = (tag: string, name: string) => {
  const m = new RegExp("\\s" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i").exec(tag);
  return m ? tidy(m[1] ?? m[2] ?? m[3]) : "";
};
/** At most two sentences, word for word. */
const twoSentences = (s: string) => {
  const parts = s.match(/[^.!?]+[.!?]+(\s|$)/g);
  return (parts ? parts.slice(0, 2).join("").trim() : s).slice(0, 320);
};
const first = <T,>(v: T | T[] | undefined): T | undefined => (Array.isArray(v) ? v[0] : v);
type Json = Record<string, unknown>;

/** Every JSON-LD object on the page, with @graph lists opened. */
function jsonLd(html: string): Json[] {
  const out: Json[] = [];
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (v: unknown) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") {
          out.push(v as Json);
          walk((v as Json)["@graph"]);
        }
      };
      walk(JSON.parse(m[1].trim()));
    } catch {
      // A broken block is skipped; the tags below still count.
    }
  }
  return out;
}
const typesOf = (o: Json) => ([] as unknown[]).concat(o["@type"] ?? []).map(String);
const PLACE = /Organization|Corporation|LocalBusiness|Store|Restaurant|Hotel|LodgingBusiness|Dentist|Physician|MedicalBusiness|LegalService|Attorney|ProfessionalService|FinancialService|RealEstateAgent|TravelAgency|EducationalOrganization|NGO|SoftwareApplication|Brand/i;

function addressText(a: unknown): string {
  const o = first(a as Json | Json[]);
  if (typeof o === "string") return tidy(o);
  if (!o || typeof o !== "object") return "";
  return [o.streetAddress, o.postalCode, o.addressLocality, o.addressRegion, typeof o.addressCountry === "object" ? (o.addressCountry as Json)?.name : o.addressCountry].map(tidy).filter(Boolean).join(", ");
}
function hoursText(o: Json): string {
  const plain = ([] as unknown[]).concat(o.openingHours ?? []).map(tidy).filter(Boolean);
  if (plain.length) return plain.join("; ");
  const spec = ([] as unknown[]).concat(o.openingHoursSpecification ?? []) as Json[];
  return spec
    .map((s) => {
      const days = ([] as unknown[]).concat(s.dayOfWeek ?? []).map((d) => tidy(String(d)).replace(/^https?:\/\/schema\.org\//, "").slice(0, 3));
      return days.length && s.opens && s.closes ? days.join(", ") + " " + tidy(s.opens) + "-" + tidy(s.closes) : "";
    })
    .filter(Boolean)
    .join("; ");
}

export function extract(html: string, pageUrl: URL): { business: PageBusiness; sources: Record<string, string>; colors: { main?: string }; types: string[]; text: string } {
  const business: PageBusiness = {};
  const sources: Record<string, string> = {};
  const set = (key: keyof PageBusiness, value: string, source: string) => {
    if (value && !business[key]) {
      business[key] = value;
      sources[key] = source;
    }
  };
  const head = html.slice(0, 400_000);
  const meta: Record<string, string> = {};
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const key = (attr(m[0], "property") || attr(m[0], "name")).toLowerCase();
    const content = attr(m[0], "content");
    if (key && content && !meta[key]) meta[key] = content;
  }
  const abs = (u: string) => {
    try {
      const x = new URL(u, pageUrl);
      return x.protocol === "https:" ? x.toString() : "";
    } catch {
      return "";
    }
  };

  // 3a. schema.org JSON-LD: the page's own structured statement about the business.
  const blocks = jsonLd(html);
  const org = blocks.find((o) => typesOf(o).some((t) => PLACE.test(t)) && tidy(o.name)) || blocks.find((o) => typesOf(o).includes("WebSite") && tidy(o.name));
  const types = blocks.flatMap(typesOf);
  if (org) {
    const where = "JSON-LD " + (typesOf(org)[0] || "object");
    set("name", tidy(org.name), where + " name");
    set("tagline", tidy(org.slogan), where + " slogan");
    set("summary", twoSentences(tidy(org.description)), where + " description");
    set("email", tidy(org.email).replace(/^mailto:/i, ""), where + " email");
    set("phone", tidy(org.telephone), where + " telephone");
    set("address", addressText(org.address), where + " address");
    set("hours", hoursText(org), where + " opening hours");
    const logo = first(org.logo as Json | Json[] | string);
    set("logo", abs(typeof logo === "string" ? logo : tidy((logo as Json | undefined)?.url)), where + " logo");
  }

  // 3b. Open Graph and the page's title and description.
  const title = tidy((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head) || [])[1]);
  set("name", meta["og:site_name"] || "", "og:site_name");
  set("name", meta["application-name"] || "", "application-name");
  set("name", tidy(title.split(/\s[|\u2013\u2014\u00b7:-]\s/)[0]), "<title>, up to the first separator");
  const ogTitle = meta["og:title"] || "";
  if (ogTitle && business.name && !ogTitle.toLowerCase().includes(business.name.toLowerCase()) && ogTitle.length <= 90) set("tagline", ogTitle, "og:title");
  set("summary", twoSentences(meta["description"] || ""), "meta description");
  set("summary", twoSentences(meta["og:description"] || ""), "og:description");

  // 3c. Contact links the page itself carries.
  const mail = /href\s*=\s*["']mailto:([^"'?]+)/i.exec(html);
  if (mail && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(decodeURIComponent(mail[1]))) set("email", decodeURIComponent(mail[1]).trim(), "mailto link");
  const tel = /href\s*=\s*["']tel:([^"']+)/i.exec(html);
  if (tel) set("phone", decodeURIComponent(tel[1]).replace(/[^\d+() -]/g, "").trim(), "tel link");

  // 3d. The logo: an image that says it is one, then the page's icon. Never og:image: that is usually a photo.
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    if (business.logo) break;
    const says = (attr(m[0], "class") + " " + attr(m[0], "id") + " " + attr(m[0], "alt") + " " + attr(m[0], "src")).toLowerCase();
    if (/\blogo\b|logo[-_.]/.test(says) && attr(m[0], "src") && !/^data:/.test(attr(m[0], "src"))) set("logo", abs(attr(m[0], "src")), "<img> marked as the logo");
  }
  for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
    if (business.logo) break;
    if (/apple-touch-icon/i.test(attr(m[0], "rel")) && attr(m[0], "href")) set("logo", abs(attr(m[0], "href")), "apple-touch-icon");
  }

  const color = meta["theme-color"] || "";
  const text = tidy(html.replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).slice(0, 6000);
  return { business, sources, colors: /^#[0-9a-f]{3,8}$/i.test(color) ? { main: color } : {}, types, text };
}

// ---- 3e. More of the site: the pages a 3-minute challenge also reads, and what they state ----

/** What the linked pages may give: questions with their answers, and services. Only what a page states, word for word. */
export type PageContent = { faqs: { q: string; a: string }[]; services: string[]; pages: string[] };
export const CONTENT_LIMITS = { pages: 5, faqs: 30, services: 30, question: 300, answer: 1500, service: 120 };

/** Words in a link's address or text that point to a page worth reading for a plug-in's content. */
const WORTH = /\b(faq|faqs|questions|services?|what-we-do|what we do|offer|offerings|treatments|practice-areas|practice areas|solutions|hours|opening|contact|about)\b/i;

/**
 * Up to `max` pages of the same site that the home page links to and whose address or link text says they hold
 * services, questions, hours or contact details. Same host only, https only, no files, no query strings, the order
 * the home page gives them in.
 */
export function linkedPages(html: string, home: URL, max = CONTENT_LIMITS.pages): URL[] {
  const out: URL[] = [];
  const seen = new Set<string>([home.pathname.replace(/\/$/, "") || "/"]);
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (out.length >= max) break;
    let u: URL;
    try {
      u = new URL(decode(m[1]), home);
    } catch {
      continue;
    }
    if (u.protocol !== "https:" || u.host !== home.host || u.search || /\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp[34])$/i.test(u.pathname)) continue;
    const path = u.pathname.replace(/\/$/, "") || "/";
    if (seen.has(path)) continue;
    // The address says it, or a short link text does ("Services", "Our FAQ"): a longer text naming a service is not enough.
    const label = tidy(m[2].replace(/<[^>]+>/g, " "));
    if (!WORTH.test(path.replace(/[-_/]+/g, " ")) && !(label.split(" ").length <= 3 && WORTH.test(label))) continue;
    seen.add(path);
    u.hash = "";
    out.push(u);
  }
  return out;
}

const strip = (s: string) => tidy(s.replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " "));

/**
 * The questions and services one page states, by rules only: schema.org FAQPage and Service/Offer data, <details>
 * blocks with a question as their summary, a question heading followed by its paragraph, and the list items of a
 * page whose address or main heading says it lists services. Nothing is rewritten: a value is the page's own text.
 */
export function extractContent(html: string, pageUrl: URL): Omit<PageContent, "pages"> {
  const L = CONTENT_LIMITS;
  const faqs: { q: string; a: string }[] = [];
  const services: string[] = [];
  const addFaq = (q: string, a: string) => {
    q = q.slice(0, L.question).trim();
    a = a.slice(0, L.answer).trim();
    if (q.length < 6 || a.length < 2 || !/\?$/.test(q) || faqs.some((f) => f.q.toLowerCase() === q.toLowerCase())) return;
    faqs.push({ q, a });
  };
  const addService = (v: string) => {
    v = v.replace(/\s*[|:–—-]\s*$/, "").trim();
    if (v.length < 3 || v.length > L.service || /[.!?]$/.test(v) && v.split(" ").length > 8 || services.some((x) => x.toLowerCase() === v.toLowerCase())) return;
    services.push(v);
  };
  for (const o of jsonLd(html)) {
    const t = typesOf(o);
    if (t.includes("FAQPage")) {
      for (const q of ([] as unknown[]).concat(o.mainEntity ?? []) as Json[]) {
        const ans = first(q?.acceptedAnswer as Json | Json[]);
        addFaq(tidy(q?.name), strip(String(ans?.text ?? "")));
      }
    }
    if (t.some((x) => /^(Service|Product|Offer)$/.test(x)) && tidy(o.name)) addService(tidy(o.name));
    for (const key of ["hasOfferCatalog", "makesOffer"]) {
      const walk = (v: unknown, depth: number) => {
        if (depth > 4 || !v) return;
        if (Array.isArray(v)) return v.forEach((x) => walk(x, depth));
        if (typeof v !== "object") return;
        const x = v as Json;
        const named = tidy((x.itemOffered as Json | undefined)?.name) || (typesOf(x).some((y) => /Service|Product/.test(y)) ? tidy(x.name) : "");
        if (named) addService(named);
        walk(x.itemListElement, depth + 1);
        walk(x.itemOffered, depth + 1);
      };
      walk(o[key], 0);
    }
  }
  for (const m of html.matchAll(/<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi)) addFaq(strip(m[1]), strip(m[2]));
  for (const m of html.matchAll(/<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>\s*((?:<p\b[^>]*>[\s\S]*?<\/p>\s*){1,3})/gi)) addFaq(strip(m[1]), strip(m[2]));
  // Only a page whose address says it lists services gives its headings as services.
  if (/(^|\/)(services?|our-services|what-we-do|treatments|offerings|practice-areas|solutions)(\/|$)/i.test(pageUrl.pathname)) {
    const main = (/<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html) || [, html.replace(/<(header|nav|footer)\b[\s\S]*?<\/\1>/gi, " ")])[1] as string;
    for (const m of main.matchAll(/<h[2-3]\b[^>]*>([\s\S]*?)<\/h[2-3]>/gi)) addService(strip(m[1]));
    if (services.length < 3) for (const m of main.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) if (!/<a\b/i.test(m[1]) || strip(m[1]).split(" ").length <= 6) addService(strip(m[1]));
  }
  return { faqs: faqs.slice(0, L.faqs), services: services.slice(0, L.services) };
}

/** Adds one page's questions and services to what was read so far, without repeats and within the limits. */
export function mergeContent(into: PageContent, more: Omit<PageContent, "pages">): PageContent {
  for (const f of more.faqs) if (into.faqs.length < CONTENT_LIMITS.faqs && !into.faqs.some((x) => x.q.toLowerCase() === f.q.toLowerCase())) into.faqs.push(f);
  for (const v of more.services) if (into.services.length < CONTENT_LIMITS.services && !into.services.some((x) => x.toLowerCase() === v.toLowerCase())) into.services.push(v);
  return into;
}

// ---- 4. The industry: a stand-in for the server's small model. It only ever chooses from this list. ----

// slug, name and main function as in plugins/<slug>/README.md.
const INDUSTRIES: [slug: string, name: string, main: string, types: RegExp | null, words: string[]][] = [
  ["restaurants", "Restaurants & Food Service", "Order ahead and takeaway", /Restaurant|FoodEstablishment|Bakery|BarOrPub/, ["restaurant", "menu", "dining", "chef", "cuisine", "brunch", "takeaway"]],
  ["coffee-shops", "Coffee Shops & Cafes", "Mobile order-ahead for pickup", /CafeOrCoffeeShop/, ["coffee", "cafe", "espresso", "roastery", "barista"]],
  ["hospitality", "Hospitality & Hotels", "Room availability, rates and booking requests", /Hotel|LodgingBusiness|Resort|BedAndBreakfast/, ["hotel", "rooms", "suites", "resort", "guests", "check-in", "stay"]],
  ["vacation-rentals", "Vacation Rentals", "Home availability, nightly rates and booking", /VacationRental/, ["vacation rental", "villa", "holiday home", "cabin", "sleeps", "self-catering"]],
  ["dental", "Dental Practices", "Book cleanings, exams and consults", /Dentist/, ["dentist", "dental", "orthodont", "teeth", "implants"]],
  ["healthcare", "Healthcare & Clinics", "Find and request appointments", /Physician|MedicalClinic|Hospital|MedicalBusiness/, ["clinic", "patients", "doctor", "medical", "health care"]],
  ["legal", "Legal Services", "Book an initial consultation", /LegalService|Attorney|Notary/, ["law firm", "attorney", "lawyer", "legal", "litigation"]],
  ["accounting", "Tax & Accounting", "Book a tax or bookkeeping consult", /AccountingService/, ["accounting", "accountant", "bookkeeping", "tax return", "audit", "payroll"]],
  ["real-estate", "Real Estate", "Request property showings", /RealEstateAgent/, ["real estate", "homes for sale", "listings", "realtor", "property for sale"]],
  ["fitness", "Fitness & Gyms", "Book classes, trials and tours", /ExerciseGym|HealthClub|SportsActivityLocation/, ["gym", "fitness", "classes", "membership", "personal training", "yoga", "pilates"]],
  ["beauty", "Beauty & Salons", "Book salon services with a stylist", /BeautySalon|HairSalon|NailSalon|DaySpa/, ["salon", "hair", "nails", "beauty", "spa", "lashes"]],
  ["retail", "Retail & E-commerce", "Product search and reserve in store", /Store|OnlineStore/, ["shop", "store", "add to cart", "free shipping", "collection", "checkout"]],
  ["saas", "SaaS & Software", "Book a product demo", /SoftwareApplication|WebApplication/, ["software", "platform", "book a demo", "pricing", "integrations", "api", "free trial", "sign up", "app", "dashboard"]],
  ["agencies", "Marketing Agencies", "Book a strategy call", null, ["agency", "branding", "campaigns", "seo", "creative", "social media marketing", "web design"]],
  ["consulting", "Consulting & Professional Services", "Book a discovery call", /ProfessionalService|ConsultingBusiness/, ["consulting", "consultancy", "advisory", "advisors", "strategy", "clients", "our services", "expertise", "transformation"]],
  ["financial-services", "Financial Services & Banking", "Book a banker or advisor meeting", /FinancialService|BankOrCreditUnion/, ["bank", "banking", "loans", "savings", "credit union"]],
  ["insurance", "Insurance", "Quote request intake", /InsuranceAgency/, ["insurance", "policy", "coverage", "claims", "get a quote"]],
  ["events", "Events & Conferences", "Venue availability, pricing and date holds", /EventVenue|Event/, ["conference", "summit", "speakers", "agenda", "attendees", "register now", "venue"]],
  ["chambers", "Chambers of Commerce & Business Associations", "Chamber information, membership enquiries and member businesses", null, ["chamber of commerce", "members", "membership", "business community", "member directory", "business alliance", "economic development"]],
  ["nonprofits", "Nonprofits & Charities", "Volunteer and donation requests", /NGO|NonprofitOrganization/, ["donate", "nonprofit", "charity", "volunteer", "our mission", "foundation"]],
  ["education", "Education & Schools", "Book campus visits and info sessions", /School|EducationalOrganization|CollegeOrUniversity/, ["school", "students", "courses", "curriculum", "admissions", "learning"]],
  ["home-services", "Local & Home Services", "Estimate a local home service", /HomeAndConstructionBusiness|Plumber|Electrician|HVACBusiness/, ["plumbing", "electrician", "hvac", "repair", "installation", "free estimate", "contractor"]],
  ["automotive", "Automotive & Dealerships", "Book service and test drives", /AutoRepair|AutoDealer|AutomotiveBusiness/, ["auto repair", "car service", "dealership", "vehicles", "oil change", "tires"]],
  ["travel", "Travel & Tourism", "Tour and trip availability with price per traveller", /TravelAgency/, ["travel agency", "tours", "itinerary", "destinations", "holidays", "trips"]],
  ["coworking", "Coworking & Offices", "Desk and office availability and rates", /CoworkingSpace/, ["coworking", "hot desk", "private office", "meeting rooms", "day pass"]],
  ["recruiting", "Recruiting & Staffing", "Book an intro call for employers or candidates", /EmploymentAgency/, ["recruitment", "staffing", "candidates", "job seekers", "talent", "hiring"]],
  ["photography", "Photography & Creative", "Book a shoot or consultation", null, ["photographer", "photography", "photo shoot", "portraits", "wedding photos"]],
  ["veterinary", "Veterinary & Pet Care", "Book pet appointments", /VeterinaryCare/, ["veterinary", "vet", "pets", "animal hospital"]],
];

/** The best-fitting industry and three alternatives, or null when the page gives no hint at all. */
export function pickIndustry(text: string, types: string[]): PagePreview["industry"] {
  const low = " " + text.toLowerCase() + " ";
  const scored = INDUSTRIES.map(([slug, name, main, re, words]) => {
    let score = re && types.some((t) => re.test(t)) ? 6 : 0;
    for (const w of words) {
      const hits = low.split(new RegExp("\\b" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b")).length - 1;
      score += Math.min(hits, 3) * (w.includes(" ") ? 2 : 1);
    }
    return { slug, name, main, score };
  })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  return { slug: scored[0].slug, name: scored[0].name, main: scored[0].main, alternatives: scored.slice(1, 4).map(({ slug, name, main }) => ({ slug, name, main })) };
}

// ---- 5. All of it, in order ----

export async function readHomePage(website: string, opts: { name?: string; pages?: number } = {}): Promise<PageResult> {
  const started = Date.now();
  const safe = await safeAddress(website);
  if (!safe.ok) return safe;
  const home = new URL("/", safe.url);
  const robots = await get(new URL("/robots.txt", home), "text/plain");
  if (!("error" in robots) && robots.status === 200 && robotsForbids(robots.text, "/")) return { ok: false, reason: "blocked_by_site", detail: "robots.txt asks robots not to read the home page" };
  const page = await get(home, "text/html,application/xhtml+xml");
  if ("error" in page) return page.error;
  if (page.status === 401 || page.status === 403 || page.status === 429) return { ok: false, reason: "blocked_by_site", detail: "the site answered " + page.status };
  if (page.status >= 400) return { ok: false, reason: "unreachable", detail: "the site answered " + page.status };
  if (!/html/i.test(page.type) && !/<html[\s>]/i.test(page.text.slice(0, 2000))) return { ok: false, reason: "not_a_web_page" };
  const got = extract(page.text, page.url);
  if (opts.name && !got.business.name) {
    got.business.name = opts.name.trim().slice(0, 80);
    got.sources.name = "given by the visitor";
  }
  if (!got.business.name) return { ok: false, reason: "needs_name" };
  // The 3-minute challenge also reads the pages the home page links to for services, questions, hours and contact.
  let content: PageContent | undefined;
  if (opts.pages) {
    content = mergeContent({ faqs: [], services: [], pages: [] }, extractContent(page.text, page.url));
    const robotsText = !("error" in robots) && robots.status === 200 ? robots.text : "";
    for (const u of linkedPages(page.text, page.url, Math.min(opts.pages, CONTENT_LIMITS.pages))) {
      if (robotsText && robotsForbids(robotsText, u.pathname)) continue;
      const more = await get(u, "text/html,application/xhtml+xml");
      if ("error" in more || more.status >= 400 || !/html/i.test(more.type)) continue;
      mergeContent(content, extractContent(more.text, more.url));
      content.pages.push(u.pathname);
      if (!got.business.hours || !got.business.address) {
        const extra = extract(more.text, more.url).business;
        if (!got.business.hours && extra.hours) { got.business.hours = extra.hours; got.sources.hours = u.pathname + ": opening hours"; }
        if (!got.business.address && extra.address) { got.business.address = extra.address; got.sources.address = u.pathname + ": address"; }
      }
    }
  }
  return {
    ok: true,
    preview: {
      ...(content ? { content } : {}),
      website: page.url.origin,
      business: got.business,
      sources: got.sources,
      missing: FIELDS.filter((f) => !got.business[f]),
      colors: got.colors,
      industry: pickIndustry([got.business.name, got.business.tagline, got.business.summary, got.text].join(" "), got.types),
      read_ms: Date.now() - started,
    },
  };
}

// ---- Run it: npx tsx activities/page-reader.ts https://www.example.com ----
if (process.argv[1] && /page-reader\.ts$/.test(process.argv[1]) && process.argv[2]) {
  readHomePage(process.argv[2]).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  });
}
