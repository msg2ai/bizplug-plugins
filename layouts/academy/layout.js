// Academy: a school's courses as the first screen, drawn from ctx.lessons. The next lesson fills the top with its course's
// picture, then the stars, the favorites and a big cover per course. The pictures (data-lay-cover), the languages and
// notices (slot "bars") and keeping the stars (slot "progress") are the card's own. Without lessons it is a plain menu.
function render(ctx) {
  var h = ctx.h, b = ctx.business, L = ctx.lessons, SHOWN = 8;
  var t = function (text, o) { return h(ctx.t(text, o)); };
  var P = {
    play: '<path d="M8 5.200v13.600L19 12z"/>',
    star: '<path d="m12 2.600 2.900 6 6.600.900-4.800 4.600 1.200 6.500-5.900-3.200-5.900 3.200 1.200-6.500L2.500 9.500l6.600-.900z"/>',
    heart: '<path d="M12 20.300 4.600 13a4.900 4.900 0 0 1 0-6.900 4.800 4.800 0 0 1 6.800 0l.6.700.6-.700a4.800 4.800 0 0 1 6.800 0 4.900 4.900 0 0 1 0 6.900z"/>'
  };
  var I = function (n) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + P[n] + "</svg>"; };

  var logo = b.logo ? '<span class="ac-logo' + (b.logoWide ? " ac-wide" : "") + '"><img src="' + h(b.logo) + '" alt="' + (b.logoWide ? h(b.name) : "") + '" data-fallback="' + h(b.initials) + '"></span>' : '<span class="ac-logo" aria-hidden="true">' + h(b.initials) + "</span>";
  var head = "<header>" + logo + (b.logo && b.logoWide ? "" : "<b>" + h(b.name) + "</b>") + "</header>";
  var banner = b.banner ? '<img class="ac-banner" src="' + h(b.banner) + '" alt="">' : "";

  // The rest of the menu: a tutor also takes bookings and questions. The lessons are the page itself.
  var rows = ctx.options.filter(function (o) { return !L || o.kind !== "learn"; }).map(function (o) {
    return '<button class="ac-row" data-open="' + o.index + '"><span class="ac-ic">' + o.icon + "</span><span><b>" + h(o.title) + "</b>" + (o.description ? "<span>" + h(o.description) + "</span>" : "") + "</span></button>";
  }).join("");
  rows = rows ? '<div class="ac-rows">' + rows + "</div>" : "";
  if (!L) return '<div class="ac"><div class="ac-hero ac-plain">' + head + (b.subtitle ? "<p>" + h(b.subtitle) + "</p>" : "") + '</div><div class="ac-body">' + banner + rows + "</div></div>";

  var byId = function (id) { return L.courses.filter(function (c) { return c.id === id; })[0]; };
  var color = function (c) { return ' style="--c0:' + h(c.colors[0]) + ";--c1:" + h(c.colors[1]) + '"'; };
  var art = function (c) { return '<span class="ac-art" data-lay-cover="' + h(c.id) + '" aria-hidden="true"></span>'; };
  var many = function (c) { return c.lessons.length === 1 ? t("1 lesson") : t("{n} lessons", { n: c.lessons.length }); };
  // One mark per lesson; a long course gets one bar.
  var pips = function (c) {
    var all = c.lessons.length, marks = all > 10 ? '<i class="ac-part" style="--s:' + c.done / all + '"></i>' : c.lessons.map(function (l) { return "<i" + (l.stars ? ' class="ac-on"' : "") + "></i>"; }).join("");
    return '<span class="ac-pips" role="img" aria-label="' + t("{n} of {t} lessons done", { n: c.done, t: all }) + '">' + marks + "</span>";
  };
  var heart = function (c) { return L.favorites ? '<button class="ac-heart" data-learn="favorite:' + h(c.id) + '" aria-pressed="' + c.favorite + '" aria-label="' + t("Favorite") + ": " + h(c.name) + '"><i>' + I("heart") + "</i></button>" : ""; };

  // The top: the lesson to play now, or, when every lesson is done, a course to be quizzed on.
  var n = L.next, c = n ? byId(n.course) : L.courses.filter(function (x) { return x.favorite; })[0] || L.courses[0];
  var go = n ? 'data-learn="lesson:' + h(n.id) + '"' : 'data-learn="' + (c.quiz ? "quiz:" : "course:") + h(c.id) + '"';
  var hero = '<section class="ac-hero"' + color(c) + ">" + art(c) + head + '<div class="ac-in"><span class="ac-up">' + (n ? t(L.stars.got ? "Continue learning" : "Start here") : "✓ " + t("Finished")) + "</span><h1>" + h(n ? n.name : c.name) + "</h1>" +
    (n ? '<button class="ac-course" data-learn="course:' + h(c.id) + '">' + h(c.name) + "</button>" : "") +
    '<button class="ac-go" ' + go + ">" + I("play") + "<span>" + (n ? t(L.stars.got ? "Continue" : "Start") : t(c.quiz ? "Course quiz" : "Start learning")) + "</span></button>" +
    '<div class="ac-meta">' + pips(c) + (n ? "<span>" + t("Lesson {n} of {t}", { n: n.number, t: c.lessons.length }) + " · " + t("{n} min", { n: n.minutes }) + "</span>" : "<span>" + many(c) + "</span>") + "</div></div></section>";

  // The stars: one bar per course, or one for all of them when there are many courses.
  var got = function (x) { return x.lessons.reduce(function (sum, l) { return sum + l.stars; }, 0) / (x.lessons.length * 3 || 1); };
  var bars = L.courses.length > 12 ? [L.stars.got / L.stars.all] : L.courses.map(got);
  var stars = L.stars.got ? '<section class="ac-stars"><span class="ac-n">' + I("star") + "<span>" + t("{n} of {t} stars", { t: L.stars.all }).replace("{n}", "<b>" + L.stars.got + "</b>") + '</span></span><span class="ac-shelf" aria-hidden="true">' + bars.map(function (s) { return '<i style="--s:' + s + '"></i>'; }).join("") + "</span></section>" : "";

  var favs = L.courses.filter(function (x) { return x.favorite; });
  var favorites = favs.length ? "<h2>" + t("Favorites") + '</h2><div class="ac-favs">' + favs.map(function (x) {
    return '<div class="ac-tile"><button class="ac-fav" data-learn="course:' + h(x.id) + '"' + color(x) + ">" + art(x) + "<b>" + h(x.name) + "</b></button>" + heart(x) + "</div>";
  }).join("") + "</div>" : "";

  // The course at the top comes last here: it already has the most room.
  var rest = L.courses.filter(function (x) { return !x.favorite; });
  rest = rest.filter(function (x) { return x !== c; }).concat(rest.filter(function (x) { return x === c; }));
  var cut = !ctx.ui.all && rest.length > SHOWN + 1, list = cut ? rest.slice(0, SHOWN) : rest;
  var courses = list.length ? "<h2>" + t(favs.length ? "More courses" : "All courses") + '</h2><div class="ac-list">' + list.map(function (x) {
    return '<div class="ac-tile"><button class="ac-cover" data-learn="course:' + h(x.id) + '"' + color(x) + ">" + art(x) + '<span class="ac-tx"><b>' + h(x.name) + '</b><span class="ac-lv">' + (x.level ? h(x.level) + " · " : "") + many(x) + "</span>" + pips(x) + "</span></button>" + heart(x) + "</div>";
  }).join("") + "</div>" + (cut ? '<button class="ac-more" data-lay="all:1">' + t("All courses") + " (" + rest.length + ")</button>" : "") : "";

  return '<div class="ac">' + hero + '<div class="ac-body"><div class="ac-bars" data-lay-slot="bars"></div>' + stars + favorites + courses + rows + banner + '<div data-lay-slot="progress"></div></div></div>';
}
