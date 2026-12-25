// Watch value history: one watch's past prices as a line. Tap a date and see the change from then to the latest price.
// Every figure is a row the store filled in, with its source beside it. Percentages are worked out here from those
// figures alone; nothing is filled in between dates, converted between currencies or carried into the future.
function render(ctx) {
  var h = ctx.h;
  var got = ctx.results.get_watch_values;
  if (!got) return '<div class="act-wait"><i></i><i></i><i></i></div>';
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  // "2021-05" or "2021" as a place on the time line; a whole year sits in its middle.
  function when(d) {
    var m = /^(\d{4})(?:-(\d{2}))?/.exec(String(d).trim());
    return m ? Number(m[1]) + (m[2] ? (Number(m[2]) - 0.5) / 12 : 0.5) : NaN;
  }
  function said(d) {
    var m = /^(\d{4})(?:-(\d{2}))?/.exec(String(d).trim());
    return m ? (m[2] ? MONTHS[Number(m[2]) - 1] + " " : "") + m[1] : "";
  }
  function pairs(t, sep) {
    return String(t || "").split(sep).map(function (x) {
      var i = x.indexOf("=");
      return { d: x.slice(0, i).trim(), v: x.slice(i + 1).trim(), t: when(x) };
    }).filter(function (x) { return x.d && x.v && !isNaN(x.t); }).sort(function (a, b) { return a.t - b.t; });
  }
  var list = (got.rows || []).map(function (r) {
    var p = pairs(r.prices, ",").map(function (x) { return { d: x.d, t: x.t, v: Number(x.v) }; }).filter(function (x) { return x.v > 0; });
    var hi = 0;
    p.forEach(function (x, i) { if (x.v > p[hi].v) hi = i; });
    return { r: r, p: p, hi: hi, last: p.length - 1, e: pairs(r.events, "|") };
  }).filter(function (w) { return w.p.length > 1; });
  if (!list.length) return '<p class="act-note">The store has not added any price histories yet.</p>';

  function money(w, v) { return h(w.r.currency) + String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
  function change(a, b) { return Math.round((b / a - 1) * 100); }
  function pct(n) { return n === 0 ? "0%" : (n > 0 ? "+" : "\u2212") + Math.abs(n) + "%"; }
  function dir(n) { return n > 0 ? "up" : n < 0 ? "down" : ""; }

  var at = Math.min(Math.max(Number(ctx.ui.w) || 0, 0), list.length - 1), w = list[at], p = w.p;
  var now = p[w.last];

  /* ---- the range: all, or the last years when there are enough prices in them ---- */
  var spans = [["", "All"], ["3", "3 years"], ["1", "1 year"]].filter(function (s) {
    return !s[0] || (now.t - p[0].t > Number(s[0]) + 0.3 && p.filter(function (x) { return x.t >= now.t - Number(s[0]) - 0.01; }).length > 3);
  });
  var span = spans.some(function (s) { return s[0] === ctx.ui.y; }) ? ctx.ui.y || "" : "";
  var first = 0;
  if (span) while (p[first].t < now.t - Number(span) - 0.01) first++;
  var seen = p.slice(first);
  var sel = ctx.ui.p === undefined || ctx.ui.p === "" ? first : Math.min(Math.max(Number(ctx.ui.p) || 0, first), w.last);
  var from = p[sel];

  /* ---- the chart ---- */
  var most = 0;
  seen.forEach(function (x) { most = Math.max(most, x.v); });
  var unit = Math.pow(10, Math.floor(Math.log(most) / Math.LN10)), step = [0.2, 0.25, 0.5, 1, 2].map(function (k) { return k * unit; }).filter(function (k) { return most / k <= 4.6; })[0] || unit * 2;
  var ceil = Math.ceil((most * 1.04) / step) * step, t0 = seen[0].t, t1 = now.t;
  function X(t) { return ((t - t0) / (t1 - t0)) * 100; }
  function Y(v) { return 100 - (v / ceil) * 100; }
  function f(n) { return n.toFixed(2); }
  function path(pts) { return pts.map(function (x, i) { return (i ? "L" : "M") + f(X(x.t)) + " " + f(Y(x.v)); }).join(""); }
  function chart() {
    var grid = "", years = "", cols = "", v, y;
    for (v = 0; v <= ceil + 1; v += step) grid += '<div class="wv-line" style="bottom:' + f((v / ceil) * 100) + '%"><span>' + (v ? money(w, v) : "0") + "</span></div>";
    var whole = /-/.test(now.d) ? 0 : 0.5, all = [];
    for (y = Math.ceil(t0 - whole); y + whole <= t1 + 0.001; y++) all.push(y);
    var every = all.length > 6 ? 2 : 1;
    all.forEach(function (n, i) { if ((all.length - 1 - i) % every === 0) years += '<span style="left:' + f(X(n + whole)) + '%">' + n + "</span>"; });
    seen.forEach(function (x, i) {
      var l = i ? (X(x.t) + X(seen[i - 1].t)) / 2 : 0, r = i < seen.length - 1 ? (X(x.t) + X(seen[i + 1].t)) / 2 : 100;
      cols += '<button tabindex="-1" class="wv-col" style="left:' + f(l) + "%;width:" + f(r - l) + '%" title="' + h(said(x.d)) + ": " + money(w, x.v) + '" aria-label="' + h(said(x.d)) + ", " + money(w, x.v) + '" data-act-ui="p:' + (first + i) + '"></button>';
    });
    var marks = w.e.filter(function (e) { return e.t >= t0 && e.t <= t1; }).map(function (e) { return '<i class="wv-event" style="left:' + f(X(e.t)) + '%"></i>'; }).join("");
    function dot(x, cls, label) {
      var side = X(x.t) > 82 ? " end" : X(x.t) < 18 ? " start" : "";
      return '<i class="wv-dot ' + cls + side + '" style="left:' + f(X(x.t)) + "%;top:" + f(Y(x.v)) + '%">' + (label ? "<b>" + label + "</b>" : "") + "</i>";
    }
    var peak = w.hi >= first && w.hi !== sel && w.hi !== w.last ? dot(p[w.hi], "peak", money(w, p[w.hi].v)) : "";
    var tail = p.slice(sel);
    return (
      '<div class="wv-chart"><div class="wv-plot" role="img" aria-label="' + h(w.r.watch + " " + w.r.reference + ", " + said(seen[0].d) + " to " + said(now.d) + ". Highest ") + money(w, p[w.hi].v) + h(" in " + said(p[w.hi].d)) + '.">' + grid + marks +
      '<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path class="fill" d="' + path(seen) + 'L100 100L0 100Z"/><path class="line" d="' + path(seen) + '"/>' + (tail.length > 1 ? '<path class="since" d="' + path(tail) + '"/>' : "") + "</svg>" +
      peak + (sel !== w.last ? dot(from, "from", "") : "") + dot(now, "now", "") + "</div>" + '<div class="wv-hit">' + cols + '</div><div class="wv-years" aria-hidden="true">' + years + "</div></div>"
    );
  }

  /* ---- the answer to "what if I had bought it then" ---- */
  function since() {
    var n = change(from.v, now.v);
    var prev = sel > first ? "p:" + (sel - 1) : "", next = sel < w.last ? "p:" + (sel + 1) : "";
    function arrow(to, label, cls) { return '<button class="wv-step ' + cls + '" aria-label="' + label + '"' + (to ? ' data-act-ui="' + to + '"' : " disabled") + ">" + ctx.icon("back") + "</button>"; }
    return (
      '<div class="wv-since"><div class="wv-pick">' + arrow(prev, "Earlier date", "") + "<div><span>" + h(said(from.d)) + "</span><b>" + money(w, from.v) + "</b></div>" + arrow(next, "Later date", "next") + "</div>" +
      '<div class="wv-now"><span>' + h(said(now.d)) + "</span><b>" + money(w, now.v) + '</b></div><div class="wv-change ' + dir(n) + '" role="status">' + (sel === w.last ? "<span>Latest price here</span>" : "<b>" + pct(n) + "</b><span>since " + h(said(from.d)) + "</span>") + "</div></div>"
    );
  }
  function events() {
    var shown = w.e.filter(function (e) { return e.t >= t0 && e.t <= t1; });
    return shown.length ? '<ul class="wv-events">' + shown.map(function (e) { return "<li><b>" + h(said(e.d)) + "</b> " + h(e.v) + "</li>"; }).join("") + "</ul>" : "";
  }
  /* ---- every watch: from its highest price to its latest ---- */
  function falls() {
    var rows = list.map(function (x, i) {
      return { x: x, i: i, keep: x.p[x.last].v / x.p[x.hi].v, whole: change(x.p[0].v, x.p[x.last].v) };
    });
    return (
      '<section class="wv-all"><h3>Where each one stands</h3><p>The last price on record as a share of the highest, and the change from first to last. Records end at different dates.</p>' +
      rows.map(function (o) {
        var x = o.x;
        return (
          '<button class="wv-row' + (o.i === at ? " on" : "") + '" aria-pressed="' + (o.i === at) + '" data-act-ui="w:' + o.i + ';p:;y:"><span class="wv-name"><b>' + h(x.r.watch) + "</b><small>" + h(x.r.reference + ", " + said(x.p[0].d) + " to " + said(x.p[x.last].d)) + "</small></span>" +
          '<span class="wv-whole ' + dir(o.whole) + '">' + pct(o.whole) + '</span><span class="wv-bar"><i style="width:' + f(o.keep * 100) + '%"></i></span><small class="wv-keep">' + (o.keep === 1 ? "At its highest" : Math.round(o.keep * 100) + "% of its " + h(said(x.p[x.hi].d)) + " high") + "</small></button>"
        );
      }).join("") + "</section>"
    );
  }

  function priced(x) { return w.r.currency + String(Math.round(x.v)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + " in " + said(x.d); }

  /* ---- ready questions for the assistant (0.201.0), the ones on a watch's own page in the store's list ---- */
  function questions() {
    return ctx.asks({ kind: "watch", name: w.r.watch + ", reference " + w.r.reference, past: priced(p[0]) + ", highest " + priced(p[w.hi]) + ", latest " + priced(now) + " (" + w.r.basis + "; source: " + w.r.source + ")" });
  }

  /* ---- the two people to ask: the store, and the assistant itself (0.200.0; only where the card can name it) ---- */
  function asks() {
    var name = w.r.watch + " " + w.r.reference, shop = ctx.business.name || "the store";
    var chat = "Give me a full overview of the " + w.r.watch + ", reference " + w.r.reference + ": its history, its specifications, how reviewers and owners rate it, how its price has moved over the years, how it compares with similar models, and what to check when buying one. " +
      "Search the web, name the source of every rating and price, and say so when you cannot find one. " +
      "Past prices " + shop + " shows for this model: " + priced(p[0]) + ", highest " + priced(p[w.hi]) + ", latest " + priced(now) + " (" + w.r.basis + "; source: " + w.r.source + "). Use them, with their source. " +
      "Make clear which parts are not from " + shop + ". Do not forecast its price or give investment advice.";
    return (
      '<div class="act-buttons"><button class="act-btn primary" data-act-ui="f_about:' + h(name.replace(/;/g, ",")) + '" data-act-go="talk">' + (ctx.assistant ? "Ask the store" : "Ask about this watch") + "</button>" +
      (ctx.assistant ? '<button class="act-btn" data-ask-own data-ask="' + h(chat) + '">Ask ' + h(ctx.assistant) + " more about this watch</button>" : "") +
      (/^https:/.test(w.r.link || "") ? '<button class="act-btn" data-href="' + h(w.r.link) + '">See the source</button>' : "") + "</div>" +
      (ctx.assistant ? '<p class="act-note">' + h(ctx.assistant.charAt(0).toUpperCase() + ctx.assistant.slice(1)) + " gives its history, ratings, past prices and more in the chat, from what it knows and finds on the web. That answer does not come from " + h(shop) + ".</p>" : "")
    );
  }

  return (
    '<div class="wv-pickers" role="group" aria-label="Watch">' + list.map(function (x, i) {
      return '<button class="' + (i === at ? "on" : "") + '" aria-pressed="' + (i === at) + '" data-act-ui="w:' + i + ';p:;y:">' + h(x.r.watch) + "</button>";
    }).join("") + "</div>" +
    '<div class="wv-head"><div><h3>' + h(w.r.watch) + " <span>" + h(w.r.reference) + "</span></h3>" + (w.r.about ? "<p>" + h(w.r.about) + "</p>" : "") + "</div>" +
    (spans.length > 1 ? '<div class="wv-spans" role="group" aria-label="Period">' + spans.map(function (s) { return '<button class="' + (s[0] === span ? "on" : "") + '" aria-pressed="' + (s[0] === span) + '" data-act-ui="y:' + s[0] + ';p:">' + s[1] + "</button>"; }).join("") + "</div>" : "") + "</div>" +
    since() + chart() + '<p class="act-note">Tap the chart to choose another date. ' + h(w.r.basis) + ".</p>" + events() +
    (w.r.later ? '<p class="wv-later"><b>Since then, from another source:</b> ' + h(w.r.later) + " Not drawn on the chart, because it is measured differently.</p>" : "") +
    asks() + questions() +
    '<p class="act-note">Source: ' + h(w.r.source) + ". Before inflation, servicing, insurance and selling costs. Past prices do not say what a watch will be worth, and this is not investment advice.</p>" +
    (list.length > 1 ? falls() : "")
  );
}
