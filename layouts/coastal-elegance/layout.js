// Coastal Elegance: the frame of every screen of a vacation rental's card (layout.json "shell"). ctx.shell says which screen it is
// and brings the homes, the stay, the places and what the guest saved. The calendar, the prices, the booking button, the plan and
// the guide are the card's own: they go in the empty elements marked data-lay-slot.
function render(ctx) {
  var h = ctx.h, b = ctx.business, ui = ctx.ui, s = ctx.shell, opts = ctx.options;
  var t = function (text, o) { return h(ctx.t(text, o)); };
  var P = {
    heart: '<path d="M12 20s-7.500-4.600-7.500-10.200A4.300 4.300 0 0 1 12 7a4.300 4.300 0 0 1 7.500 2.800C19.500 15.400 12 20 12 20z"/>',
    people: '<circle cx="9" cy="8" r="3.500"/><path d="M2.500 20a6.500 6.500 0 0 1 13 0"/><path d="M16 4.800a3.500 3.500 0 0 1 0 6.400M18.500 14.500a6.500 6.500 0 0 1 3 5.500"/>',
    calendar: '<rect x="3.500" y="5" width="17" height="15.500" rx="2.500"/><path d="M8 3v4M16 3v4M3.500 10h17"/>',
    pin: '<path d="M12 21s7-6 7-11.500a7 7 0 0 0-14 0C5 15 12 21 12 21z"/><circle cx="12" cy="9.500" r="2.500"/>',
    filter: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    trip: '<rect x="3" y="8" width="18" height="12" rx="2.500"/><path d="M8.500 8V6a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v2M3 13.500h18"/>',
    house: '<path d="M4 11 12 4l8 7"/><path d="M6 9.500V20h12V9.500"/><path d="M10 20v-5.500h4V20"/>',
    compass: '<circle cx="12" cy="12" r="9"/><path d="m15.500 8.500-2 5-5 2 2-5z"/>',
    book: '<path d="M12 6.500C10 5 7 4.500 3.500 5v13.500c3.500-.5 6.500 0 8.500 1.500 2-1.500 5-2 8.500-1.500V5C17 4.500 14 5 12 6.500zM12 6.500V20"/>',
    dots: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
    left: '<path d="m15 5-7 7 7 7"/>', right: '<path d="m9 5 7 7-7 7"/>', down: '<path d="m6 9 6 6 6-6"/>', x: '<path d="M6 6l12 12M18 6 6 18"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>', search: '<circle cx="11" cy="11" r="6.500"/><path d="m16 16 4.500 4.500"/>',
    expand: '<path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/>', shrink: '<path d="M20 10h-6V4M14 10l6-6M4 14h6v6M10 14l-6 6"/>',
    photos: '<rect x="3" y="6" width="14" height="13" rx="2"/><path d="M7 3h12a2 2 0 0 1 2 2v11M3 16l4-4 4 4 2-2 4 4"/>', sort: '<path d="M8 5v14M8 19l-3-3M8 19l3-3M16 19V5M16 5l-3 3M16 5l3 3"/>'
  };
  var I = function (n) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + P[n] + "</svg>"; };
  var cls = function (o) { var out = []; for (var k in o) if (o[k]) out.push("ce-" + k); return out.join(" "); };
  var slot = function (name, c) { return '<div class="lay-coastal-elegance-inner' + (c ? " " + c : "") + '" data-lay-slot="' + name + '"></div>'; };
  var img = function (src, alt) { return src ? '<img src="' + h(src) + '" alt="' + h(alt || "") + '" loading="lazy">' : '<span class="ce-noimg">' + I("house") + "</span>"; };
  // Opening something else closes the open panel, the picture viewer and the More list.
  var RESET = "more:;panel:;photo:";
  var byIndex = function (i) { return opts.filter(function (o) { return o.index === i; })[0] || null; };

  // ---- The header: the name on the left, My trip on the right, the tabs under them (in full screen: between them) ----
  function brand() {
    var inner = (b.logo ? '<span class="' + cls({ logo: true, wide: b.logoWide }) + '"><img src="' + h(b.logo) + '" alt="' + (b.logoWide ? h(b.name) : "") + '" data-fallback="' + h(b.initials) + '"></span>' : "") + (b.logo && b.logoWide ? "" : "<span class=\"ce-nm\">" + h(b.name) + "</span>");
    return s ? '<button class="ce-brand" data-shell="homes">' + inner + "</button>" : '<div class="ce-brand">' + inner + "</div>";
  }
  function tab(id, label, icon, attr) { return "<button " + attr + (s && s.tab === id ? ' aria-current="page"' : "") + ">" + I(icon) + "<span>" + label + "</span></button>"; }
  function header() {
    var tabs = "", ctl = "";
    if (s) {
      if (s.homes) tabs += tab("homes", t("{Homes} & rates", { Homes: s.words.Homes }), "house", 'data-shell="homes"');
      if (s.at.explore >= 0) tabs += tab("explore", t("Explore the area"), "compass", 'data-open="' + s.at.explore + '" data-lay="' + RESET + '"');
      if (s.at.house >= 0) tabs += tab("house", h(s.words.guide), "book", 'data-open="' + s.at.house + '" data-lay="' + RESET + '"');
      if (s.more.length) tabs += tab("more", s.homes ? t("More") : t("Menu"), "dots", 'data-shell="more"');
      if (s.homes) ctl += '<button class="ce-tripbtn" data-shell="trip"' + (s.screen === "trip" ? ' aria-current="page"' : "") + ">" + I("trip") + "<span>" + t("My trip") + "</span>" + (s.saved.count ? '<b class="ce-count">' + s.saved.count + "</b>" : "") + "</button>";
      if (s.canFull) ctl += '<button class="ce-expand" ' + (s.full ? 'data-shell="exit"' : 'data-act="fullscreen"') + ' aria-label="' + (s.full ? "Exit full screen" : "Full screen") + '" title="' + (s.full ? "Exit full screen" : "Full screen") + '">' + I(s.full ? "shrink" : "expand") + "</button>";
    }
    return '<header class="' + cls({ hd: true, one: !tabs }) + '">' + brand() + (ctl ? '<div class="ce-ctl">' + ctl + "</div>" : "") + (tabs ? '<nav class="ce-tabs" aria-label="' + t("Menu") + '">' + tabs + "</nav>" : "") + "</header>";
  }

  // ---- Options as rows: the More screen, and the whole menu where there are no homes to show ----
  function rows(list) {
    return '<div class="ce-rows">' + list.map(function (o) {
      return '<button class="ce-row" data-open="' + o.index + '">' + (o.image ? '<span class="ce-rp">' + img(o.image) + "</span>" : '<span class="ce-ri">' + o.icon + "</span>") + "<span><b>" + h(o.title) + "</b><small>" + h(o.description) + "</small></span>" + I("right") + "</button>";
    }).join("") + "</div>";
  }
  // A plugin before 0.193.0: the menu under this header, and the card's own screens behind it.
  if (!s) return '<div class="ce-root">' + header() + '<div class="ce-pad">' + rows(opts) + "</div></div>";

  var stay = s.stay, wide = s.full, homes = s.homes || [];

  // ---- The stay: dates and guests, and the panel either opens under the bar ----
  function field(what, icon, label, value, c) {
    return '<button class="' + cls({ fld: true, on: s.panel === what }) + (c ? " " + c : "") + '" data-shell="panel:' + what + '" aria-expanded="' + (s.panel === what) + '">' + I(icon) + "<span>" + (label ? "<small>" + label + "</small>" : "") + "<b>" + value + "</b></span>" + (c === "ce-sf" ? I("edit") : "") + "</button>";
  }
  function panel(only) {
    var p = s.panel;
    if (only && only.indexOf(p) < 0) return "";
    if (p !== "dates" && p !== "guests" && p !== "filters") return "";
    var body = p === "filters" ? filters() : slot(p);
    return '<section class="ce-pop ce-' + p + '" aria-label="' + (p === "dates" ? t("Dates") : p === "guests" ? t("Guests") : t("Filters")) + '"><div class="ce-poph"><h3>' + (p === "dates" ? t("Choose your dates") : p === "guests" ? t("Guests") : t("Filters")) + '</h3><button class="ce-round" data-lay="panel:" aria-label="' + t("Close") + '">' + I("x") + "</button></div>" + body +
      '<div class="ce-popf"><button class="' + cls({ cta: true }) + '" ' + (p === "filters" ? 'data-lay="panel:"' : 'data-shell="search"') + ">" + (p === "filters" ? t("Show") : t("Done")) + "</button></div></section>";
  }
  // The filters are the features some of the homes list, the ones most homes share first.
  function features() {
    var n = {}, order = [];
    homes.forEach(function (x) { x.amenities.forEach(function (a) { if (a.length > 28 || /[;:]/.test(a)) return; if (!n[a]) { n[a] = 0; order.push(a); } n[a]++; }); });
    return order.filter(function (a) { return n[a] > 1 && n[a] < homes.length; }).sort(function (x, y) { return n[y] - n[x]; }).slice(0, 8);
  }
  function chips(max) {
    var l = features(), on = ui.f || "";
    if (!l.length) return "";
    if (on && l.slice(0, max).indexOf(on) < 0) l = [on].concat(l.filter(function (a) { return a !== on; }));
    return '<div class="ce-chips">' + ['<button class="ce-chip" data-lay="f:;page:" aria-pressed="' + !on + '">' + t("All {homes}", { homes: s.words.homes }) + "</button>"].concat(l.slice(0, max).map(function (a) { return '<button class="ce-chip" data-lay="f:' + h(a) + ';page:" aria-pressed="' + (on === a) + '">' + h(a) + "</button>"; })).join("") + "</div>";
  }
  function sorts() {
    return '<div class="ce-chips">' + [["fit", "Best fit"], ["low", "Price low to high"], ["high", "Price high to low"]].map(function (x) { return '<button class="ce-chip" data-hsort="' + x[0] + '" aria-pressed="' + (s.sort === x[0]) + '">' + t(x[1]) + "</button>"; }).join("") + "</div>";
  }
  function filters() { return chips(8) + '<h4 class="ce-lbl">' + t("Sort") + "</h4>" + sorts(); }

  // ---- One home's card ----
  function facts(x, sep) {
    return [x.area && !sep ? h(x.area) : "", x.capacity ? t("Sleeps {n}", { n: x.capacity }) : "", x.bedrooms ? t(x.bedrooms === 1 ? "{n} bedroom" : "{n} bedrooms", { n: x.bedrooms }) : ""].filter(Boolean).join(" · ");
  }
  function rate(x) {
    var night = x.nightly || x.price;
    return (night ? "<b>" + h(night) + "</b> <span>/ " + t("night") + "</span>" : "") + (x.total ? " <i>·</i> <span>" + t("{total} for {nights}", { total: x.total, nights: stay.nightsLabel }) + "</span>" : "");
  }
  function heart(x) { return '<button class="ce-fav" data-shell="save:' + h(x.id) + '" aria-pressed="' + x.saved + '" aria-label="' + t(x.saved ? "Remove {name} from My trip" : "Save {name} to My trip", { name: x.name }) + '">' + I("heart") + "</button>"; }
  function badge(x) { var k = x.kind || (x.amenities.filter(function (a) { return a.length <= 20; })[0] || ""); return k ? '<span class="ce-badge">' + h(k) + "</span>" : ""; }
  function homeCard(x) {
    var n = x.photos.length, key = "p-" + x.id, at = Math.min(Number(ui[key]) || 0, Math.max(0, n - 1));
    var roll = n > 1 ? '<button class="ce-roll ce-prev" data-lay="' + h(key) + ":" + ((at + n - 1) % n || "") + '" aria-label="' + t("Previous picture") + '">' + I("left") + '</button><button class="ce-roll ce-next" data-lay="' + h(key) + ":" + ((at + 1) % n || "") + '" aria-label="' + t("Next picture") + '">' + I("right") + '</button><span class="ce-dots">' + x.photos.slice(0, 6).map(function (p, i) { return "<i" + (i === Math.min(at, 5) ? ' class="ce-lit"' : "") + "></i>"; }).join("") + "</span>" : "";
    return '<article class="ce-home"><div class="ce-pic"><button class="ce-open" data-shell="home:' + h(x.id) + '" aria-label="' + h(x.name) + '">' + img(x.photos[at]) + "</button>" + badge(x) + heart(x) + roll + "</div>" +
      '<button class="ce-cap" data-shell="home:' + h(x.id) + '"><strong>' + h(x.name) + "</strong>" + (wide && x.area ? '<span class="ce-pin">' + I("pin") + h(x.area) + "</span>" : "") + '<span class="ce-facts">' + facts(x, wide) + '</span><span class="ce-rate">' + rate(x) + "</span></button></article>";
  }

  // ---- Homes and rates ----
  function homesScreen() {
    var on = ui.f || "", list = homes.filter(function (x) { return (stay.priced ? x.free !== false : x.fits) && (!on || x.amenities.indexOf(on) >= 0); });
    var words = { n: list.length, home: s.words.home, homes: s.words.homes };
    var count = stay.priced ? t(list.length === 1 ? "1 {home} for your stay" : "{n} {homes} for your stay", words) : list.length + " " + h(list.length === 1 ? words.home : words.homes);
    var none = '<div class="ce-none">' + I("house") + "<h3>" + t("No {homes} match", { homes: s.words.homes }) + "</h3><p>" + t("Try other dates, fewer guests or another filter.") + "</p>" + (on ? '<button class="ce-ghost" data-lay="f:">' + t("All {homes}", { homes: s.words.homes }) + "</button>" : '<button class="ce-ghost" data-shell="panel:dates">' + t("Change dates") + "</button>") + "</div>";
    if (wide) {
      var hero = b.banner || "", many = features().length > 0;
      return '<div class="ce-hero"><div class="ce-himg">' + (hero ? img(hero) : "") + '</div><div class="ce-wrap ce-ht"><h1>' + t("Find your {home}", { home: s.words.home }) + "</h1>" + (b.subtitle ? "<p>" + h(b.subtitle) + "</p>" : "") + "</div></div>" +
        '<div class="ce-wrap"><div class="ce-search">' + field("dates", "calendar", t("Check-in"), stay.startLabel ? h(stay.startLabel) : t("Add dates")) + field("dates", "calendar", t("Check-out"), stay.endLabel ? h(stay.endLabel) : t("Add dates")) + field("guests", "people", t("Guests"), h(stay.guests)) + '<button class="ce-cta" data-shell="search">' + I("search") + t("Search") + "</button></div>" + panel(["dates", "guests"]) + slot("error") +
        '<div class="ce-reshead"><h2>' + count + '</h2><div class="ce-tools">' + (many ? chips(4) : "") + '<button class="ce-sorter" data-lay="sort:' + (ui.sort ? "" : "1") + '" aria-expanded="' + Boolean(ui.sort) + '">' + I("sort") + t(s.sort === "low" ? "Price low to high" : s.sort === "high" ? "Price high to low" : "Best fit") + I("down") + "</button></div></div>" + (ui.sort ? '<div class="ce-sorts">' + sorts() + "</div>" : "") +
        (list.length ? '<div class="ce-grid4">' + list.map(homeCard).join("") + "</div>" : none) + slot("note") +
        (s.at.explore >= 0 ? '<aside class="ce-band"><div>' + I("compass") + "<span><h3>" + t("Explore the area") + "</h3><p>" + t("Places to eat, beaches and things to do near your stay.") + '</p></span></div><button class="ce-ghost" data-open="' + s.at.explore + '" data-lay="' + RESET + '">' + t("Explore the area") + "</button></aside>" : "") + slot("extras") + "</div>";
    }
    var size = s.width <= 620 ? 1 : 2, all = Boolean(ui.all), pages = Math.max(1, Math.ceil(list.length / size)), page = Math.min(Number(ui.page) || 0, pages - 1), shown = all ? list : list.slice(page * size, page * size + size);
    var from = page * size + 1, to = Math.min(list.length, from + size - 1);
    return '<div class="ce-stayrow"><div class="ce-dg">' + field("dates", "calendar", "", stay.dates ? h(stay.dates) : t("Choose your dates")) + '<i class="ce-div"></i>' + field("guests", "people", "", h(stay.guests)) + '</div><button class="' + cls({ filter: true, on: s.panel === "filters" || on }) + '" data-shell="panel:filters" aria-label="' + t("Filters") + '">' + I("filter") + "<span>" + t("Filters") + "</span></button></div>" + panel() + slot("error", "ce-gut") +
      (list.length ? '<div class="' + cls({ list2: true, single: shown.length === 1 && size === 2 }) + '">' + shown.map(homeCard).join("") + "</div>" : '<div class="ce-gut">' + none + "</div>") +
      (list.length ? '<div class="ce-resfoot">' + (list.length > size ? (all ? '<button class="ce-lnk" data-lay="all:;page:">' + t("Show fewer") + "</button>" : '<button class="ce-lnk" data-shell="all">' + t("See all {n} {homes}", { n: list.length, homes: s.words.homes }) + I("right") + "</button>") : "<span></span>") +
        (all || pages < 2 ? "" : '<div class="ce-pager"><span>' + t("{range} of {n}", { range: from === to ? from : from + "–" + to, n: list.length }) + '</span><button class="ce-round" data-lay="page:' + (page > 1 ? page - 1 : "") + '"' + (page ? "" : " disabled") + ' aria-label="' + t("Previous") + '">' + I("left") + '</button><button class="ce-round" data-lay="page:' + (page + 1) + '"' + (page < pages - 1 ? "" : " disabled") + ' aria-label="' + t("Next") + '">' + I("right") + "</button></div>") + "</div>" : "") + slot("note", "ce-gut") + slot("extras", "ce-gut");
  }

  // ---- The booking panel's dates and guests, on a home's page, My trip and a plan ----
  function stayFields() { return '<div class="ce-sfs">' + field("dates", "calendar", t("Dates"), stay.dates ? h(stay.dates) + (stay.nightsLabel ? " · " + h(stay.nightsLabel) : "") : t("Choose your dates"), "ce-sf") + field("guests", "people", t("Guests"), h(stay.guests), "ce-sf") + "</div>" + panel(["dates", "guests"]); }

  // ---- One home's page: the pictures on the left, the booking panel on the right ----
  function homeScreen(x) {
    var n = x.photos.length, at = Number(ui.photo) || 0, view;
    if (at && n) {
      at = Math.min(at, n);
      view = '<div class="ce-viewer"><div class="ce-big">' + img(x.photos[at - 1], x.name) + (n > 1 ? '<button class="ce-round ce-prev" data-lay="photo:' + (at === 1 ? n : at - 1) + '" aria-label="' + t("Previous picture") + '">' + I("left") + '</button><button class="ce-round ce-next" data-lay="photo:' + (at === n ? 1 : at + 1) + '" aria-label="' + t("Next picture") + '">' + I("right") + "</button>" : "") + '<button class="ce-round ce-shut" data-lay="photo:" aria-label="' + t("Close") + '">' + I("x") + '</button></div><div class="ce-thumbs">' + x.photos.map(function (p, i) { return '<button data-lay="photo:' + (i + 1) + '"' + (i + 1 === at ? ' aria-current="true"' : "") + ' aria-label="' + t("Picture {n}", { n: i + 1 }) + '">' + img(p) + "</button>"; }).join("") + "</div></div>";
    } else {
      var show = x.photos.slice(0, 3);
      view = '<div class="ce-gallery ce-g' + Math.max(1, show.length) + '">' + (show.length ? show.map(function (p, i) { return '<button data-lay="photo:' + (i + 1) + '" aria-label="' + t("Picture {n}", { n: i + 1 }) + '">' + img(p, i ? "" : x.name) + (i === show.length - 1 && n > 1 ? "<span>" + I("photos") + t("All {n} photos", { n: n }) + "</span>" : "") + "</button>"; }).join("") : '<div class="ce-nophoto">' + img("") + "</div>") + "</div>";
    }
    return '<div class="ce-pad ce-detail"><button class="ce-back" data-shell="homes">' + I("left") + t("{Homes} & rates", { Homes: s.words.Homes }) + "</button>" +
      '<div class="ce-dtop"><div><h1>' + h(x.name) + "</h1>" + (x.area || x.kind ? '<p class="ce-pin">' + (x.area ? I("pin") : "") + h([x.area, x.kind].filter(Boolean).join(" · ")) + "</p>" : "") + '</div><button class="ce-savebig" data-shell="save:' + h(x.id) + '" aria-pressed="' + x.saved + '">' + I("heart") + "<span>" + t(x.saved ? "Saved to My trip" : "Save to My trip") + "</span></button></div>" +
      view + '<aside class="ce-panel ce-booking">' + (x.price ? '<p class="ce-from"><b>' + h(x.nightly || x.price) + "</b> " + t(x.nightly ? "a night on average" : "a night") + "</p>" : "<h3>" + t("Book your stay") + "</h3>") + stayFields() + slot("book") +
      (s.at.explore >= 0 || s.at.plan >= 0 ? '<div class="ce-sep"></div>' + (s.at.explore >= 0 ? '<button class="ce-lnk" data-open="' + s.at.explore + '" data-lay="' + RESET + '">' + I("compass") + t("Explore the area") + "</button>" : "") + (s.at.plan >= 0 ? '<button class="ce-lnk" data-cgo="plan" data-home="' + h(x.id) + '" data-lay="' + RESET + '">' + I("calendar") + t("Plan my stay") + "</button>" : "") : "") + "</aside>" +
      '<div class="ce-prose"><h2>' + t("About this {home}", { home: s.words.home }) + "</h2>" + slot("listing") +
      (s.at.house >= 0 ? '<button class="ce-lnk" data-open="' + s.at.house + '" data-lay="' + RESET + '">' + I("book") + h(s.words.guide) + "</button>" : "") + "</div></div>";
  }

  // ---- Saved places: a row each, with a way to take it out ----
  function savedPlaces() {
    return s.saved.places.map(function (x) { return '<div class="ce-sv">' + (x.image ? '<span class="ce-tiny">' + img(x.image) + "</span>" : '<span class="ce-tiny ce-i">' + I("pin") + "</span>") + "<span><b>" + h(x.name) + "</b>" + (x.label ? "<small>" + h(x.label) + "</small>" : "") + '</span><button class="ce-round" data-tsave="' + h(x.name) + '" aria-label="' + t("Remove") + " " + h(x.name) + '">' + I("x") + "</button></div>"; }).join("");
  }
  function planBtn(c) { return s.at.plan >= 0 ? '<button class="' + c + '" data-cgo="plan" data-lay="' + RESET + '">' + t("Plan my stay") + "</button>" : ""; }

  // ---- Explore the area: the host's places as picture cards, with what was saved beside them ----
  function exploreScreen(own) {
    var p = s.places, main;
    if (own) main = slot("screen", "ce-scr");
    else {
      main = '<div class="ce-chips ce-cats"><button class="ce-chip" data-ccat="" aria-pressed="' + !p.category + '">' + t("All") + "</button>" + p.categories.map(function (c) { return '<button class="ce-chip" data-ccat="' + h(c.id) + '" aria-pressed="' + (p.category === c.id) + '">' + h(c.label) + "</button>"; }).join("") + "</div>" + (p.sample ? '<p class="ce-fine">' + t("Sample data, not a real business.") + "</p>" : "") +
        (p.items.length ? '<div class="' + cls({ places: true, plain: !p.items.some(function (x) { return x.image; }) }) + '">' + p.items.map(function (x) {
          return '<article class="ce-place"><div class="' + cls({ pic: true, bare: !x.image }) + '"><button class="ce-open" data-cpick="' + h(x.id) + '" aria-label="' + h(x.name) + '">' + (x.image ? img(x.image) : I("pin")) + '</button><button class="ce-fav" data-tsave="' + h(x.name) + '" aria-pressed="' + x.saved + '" aria-label="' + t(x.saved ? "Remove {name} from My trip" : "Save {name} to My trip", { name: x.name }) + '">' + I("heart") + '</button></div><button class="ce-cap" data-cpick="' + h(x.id) + '"><span class="ce-tag">' + h([x.label, x.distance].filter(Boolean).join(" · ")) + "</span><strong>" + h(x.name) + '</strong><span class="ce-why">' + h(x.why) + "</span></button></article>";
        }).join("") + "</div>" : '<div class="ce-none">' + I("compass") + "<h3>" + t("No picks match.") + "</h3></div>") +
        (s.at.area >= 0 ? '<button class="ce-row ce-arearow" data-open="' + s.at.area + '"><span class="ce-ri">' + ctx.icon("area") + "</span><span><b>" + h((byIndex(s.at.area) || {}).title || "") + "</b><small>" + h((byIndex(s.at.area) || {}).description || "") + "</small></span>" + I("right") + "</button>" : "");
    }
    return '<div class="ce-pad">' + (own ? "" : '<div class="ce-phead"><div><h1>' + t("Explore the area") + "</h1><p>" + t("Picks from {name}, near your stay.", { name: b.name }) + "</p></div></div>") + context() + slot("error") +
      '<div class="ce-exgrid"><div>' + main + '</div><aside class="ce-panel ce-saved"><div class="ce-svh"><h3>' + t("Saved places") + '</h3><b class="ce-count">' + s.saved.places.length + "</b></div>" + (s.saved.places.length ? '<div class="ce-svl">' + savedPlaces() + "</div>" + planBtn("ce-cta") : '<div class="ce-hint">' + I("heart") + "<p>" + t("Tap the heart on a place to keep it here.") + "</p></div>") + '<button class="ce-lnk" data-shell="trip">' + t("Open My trip") + I("right") + "</button></aside></div></div>";
  }
  function context() {
    if (!stay) return "";
    var x = s.stayAt;
    return '<div class="ce-ctxbar"><button class="ce-fld" data-shell="homes">' + I("house") + "<span><b>" + (x ? h(x.name) : t("Choose your {home}", { home: s.words.home })) + "</b></span></button>" + field("dates", "calendar", "", stay.dates ? h(stay.dates) : t("Choose your dates")) + field("guests", "people", "", h(stay.guests)) + "</div>" + panel(["dates", "guests"]);
  }

  // ---- The stay beside My trip and the plan ----
  function stayPanel() {
    var x = s.stayAt || s.saved.homes[0];
    return '<aside class="ce-panel ce-booking">' + (x && x.photos[0] ? '<span class="ce-planpic">' + img(x.photos[0], x.name) + "</span>" : "") + "<h3>" + (x ? h(x.name) : t("Your stay")) + "</h3>" + (x && facts(x) ? '<p class="ce-fine">' + facts(x) + "</p>" : "") + stayFields() +
      '<button class="ce-cta" data-shell="' + (x ? "home:" + h(x.id) : "homes") + '">' + (x ? t("See dates and book") : t("Choose your {home}", { home: s.words.home })) + "</button>" + (s.at.status >= 0 ? '<button class="ce-lnk" data-open="' + s.at.status + '" data-lay="' + RESET + '">' + t("Check booking status") + "</button>" : "") + (s.whatsapp ? '<button class="ce-lnk" data-act="ctrip">' + t("Continue on WhatsApp") + "</button>" : "") + "</aside>";
  }
  function tripScreen() {
    var plan = s.plan;
    return '<div class="ce-pad"><div class="ce-phead"><div><h1>' + t("My trip") + "</h1><p>" + (stay.dates ? h([stay.dates, stay.guests].join(" · ")) : t("What you saved, in one place.")) + '</p></div></div>' + slot("error") + '<div class="ce-split"><div>' +
      (s.at.plan >= 0 ? '<div class="ce-band"><div>' + I("calendar") + "<span><h3>" + (plan ? t("Your plan") + (plan.dates ? " · " + h(plan.dates) : "") : t("Plan my stay")) + "</h3><p>" + (plan ? plan.days.slice(0, 2).map(function (d) { return "<b>" + h(d.label) + "</b> " + h(d.stops.map(function (x) { return x.name; }).slice(0, 3).join(", ")); }).join("<br>") : t("Day by day, with the places you saved first.")) + "</p></span></div>" + (plan ? '<button class="ce-ghost" data-view="plan" data-lay="' + RESET + '">' + t("Your plan") + "</button>" : planBtn("ce-ghost")) + "</div>" : "") +
      '<div class="ce-sech"><h2>' + t("Saved places") + "</h2>" + (s.at.explore >= 0 ? '<button class="ce-lnk" data-open="' + s.at.explore + '" data-lay="' + RESET + '">' + t("Explore the area") + "</button>" : "") + "</div>" + (s.saved.places.length ? '<div class="ce-svl">' + savedPlaces() + "</div>" : '<div class="ce-none ce-sm">' + I("compass") + "<p>" + t("Tap the heart on a place to keep it here.") + "</p></div>") +
      '<div class="ce-sech"><h2>' + t("Saved {homes}", { homes: s.words.homes }) + '</h2><button class="ce-lnk" data-shell="homes">' + t("{Homes} & rates", { Homes: s.words.Homes }) + "</button></div>" + (s.saved.homes.length ? '<div class="ce-grid2">' + s.saved.homes.map(homeCard).join("") + "</div>" : '<div class="ce-none ce-sm">' + I("house") + "<p>" + t("Tap the heart on a {home} to keep it here.", { home: s.words.home }) + "</p></div>") + "</div>" + stayPanel() + "</div></div>";
  }
  function houseScreen() {
    var x = s.stayAt;
    return '<div class="ce-pad"><div class="ce-split"><div>' + slot("error") + slot("screen", "ce-scr") + '</div><aside class="ce-panel ce-booking">' + (x && x.photos[0] ? '<span class="ce-planpic">' + img(x.photos[0], x.name) + "</span>" : "") + "<h3>" + (x ? h(x.name) : t("Your stay")) + "</h3>" + (stay && stay.dates ? '<p class="ce-fine">' + h([stay.dates, stay.guests].join(" · ")) + "</p>" : "") + '<button class="ce-cta" data-shell="trip">' + t("Open My trip") + "</button>" + (s.at.explore >= 0 ? '<button class="ce-lnk" data-open="' + s.at.explore + '" data-lay="' + RESET + '">' + I("compass") + t("Explore the area") + "</button>" : "") + "</aside></div></div>";
  }
  function moreScreen() {
    return '<div class="ce-pad"><div class="ce-phead"><div><h1>' + (s.homes ? t("More") : h(b.name)) + "</h1>" + (b.subtitle ? "<p>" + h(b.subtitle) + "</p>" : "") + "</div></div>" + slot("error") + (s.homes ? "" : slot("extras")) + rows(s.more.map(byIndex).filter(Boolean)) + slot("actions") + "</div>";
  }

  var body = s.screen === "list" ? homesScreen() : s.screen === "home" && s.home ? homeScreen(s.home) : s.screen === "more" ? moreScreen() : s.screen === "explore" && s.places ? exploreScreen(false) : s.screen === "trip" && stay ? tripScreen()
    : s.screen === "plan" && s.homes ? '<div class="ce-pad"><div class="ce-split"><div>' + slot("error") + slot("screen", "ce-scr") + "</div>" + stayPanel() + "</div></div>"
    : s.screen === "house" && s.homes ? houseScreen()
    : s.tab === "explore" && s.view !== "opening" && s.places ? exploreScreen(true)
    : '<div class="ce-pad ce-narrow">' + slot("error") + slot("screen", "ce-scr") + "</div>";
  return '<div class="' + cls({ root: true, full: wide }) + '">' + header() + slot("langs", "ce-gut ce-langs1") + '<main class="m-' + s.screen + '">' + body + "</main></div>";
}
