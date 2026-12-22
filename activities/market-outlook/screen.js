// Market outlook: one row per market, the open one drawn the way the business chose: a big number, 30 days as a line,
// bars, a spread, or standings (the answers ranked by the market's price, each with what it moved in a day and
// questions to put to the chat about it). A market with a guess first shows no figure until the person has guessed; the guess stays here.
function render(ctx) {
  var h = ctx.h;
  var r = ctx.results.get_markets;
  if (!r) return '<div class="act-wait"><i></i><i></i><i></i></div>';
  var list = r.markets || [];
  if (!list.length) return '<p class="act-note">There is no market to show at the moment.</p>';
  var open = ctx.ui.m === undefined ? 0 : Number(ctx.ui.m);

  function pct(c) {
    if (c === null || c === undefined) return "No price yet";
    if (c > 0 && c < 0.01) return "<1%";
    if (c > 0.99 && c < 1) return ">99%";
    return Math.round(Math.round(c * 1000) / 10) + "%";
  }
  function day(v, time) {
    var d = new Date(v);
    if (isNaN(d.getTime())) return "";
    var o = { day: "numeric", month: "short" };
    if (time) { o.hour = "numeric"; o.minute = "2-digit"; } else o.year = "numeric";
    return time ? d.toLocaleString(undefined, o) : d.toLocaleDateString(undefined, o);
  }
  function width(c) { return Math.max(0, Math.min(100, Math.round((c || 0) * 1000) / 10)); }
  // A value kept with data-act-ui may hold no ";", which separates them.
  function kept(t) { return String(t).replace(/;/g, ","); }

  function number(m) {
    return '<div class="mo-number"><b>' + h(pct(m.lead.chance)) + "</b><span>" + h(m.answer || (m.single ? m.lead.question : m.lead.name)) + '</span></div><div class="act-track"><i style="width:' + width(m.lead.chance) + '%"></i></div>';
  }
  function bars(m, mine) {
    return '<div class="act-bars">' + m.outcomes.map(function (o, i) {
      var own = String(i) === mine;
      return '<div class="act-bar' + (own || o.result === "yes" ? " mine" : "") + '"><div class="act-bar-top"><span>' + h(o.name) + (own ? ' <em class="act-mine">' + ctx.icon("check") + " Your guess</em>" : "") + "</span><b>" + h(pct(o.chance)) + '</b></div><div class="act-track"><i style="width:' + width(o.chance) + '%"></i></div></div>';
    }).join("") + "</div>" + (m.more ? '<p class="act-note">And ' + h(m.more) + (m.more === 1 ? " more answer." : " more answers.") + "</p>" : "");
  }
  // Standings: a field of contenders ranked by the market's price, on one scale from 0 to 100. A row opens (no
  // redraw: it is a <details>) to questions for the chat, which carry the figure, its source and its time.
  function standings(m, mine) {
    var when = h(day(m.read_at, true));
    var tail = " Answer in the chat from what you know and the web.";
    var of = ' in "' + m.title + '"';
    function moved(o) { return (o.change > 0 ? "up " : "down ") + Math.abs(o.change) + (Math.abs(o.change) === 1 ? " point" : " points") + " in a day"; }
    var rows = m.outcomes.map(function (o, i) {
      var own = String(i) === mine;
      var move = o.change ? '<span class="mo-move ' + (o.change > 0 ? "up" : "down") + '" title="' + h(moved(o)) + '">' + (o.change > 0 ? "&#9650; " : "&#9660; ") + Math.abs(o.change) + "</span>" : "";
      var asks = '<button class="act-btn" data-ask="' + h("Make the case for " + o.name + of + ". " + m.source + "'s market price puts it at " + pct(o.chance) + " (read " + day(m.read_at, true) + "): a market price, not a forecast." + tail) + '">Make the case</button>' +
        (o.change ? '<button class="act-btn" data-ask="' + h("Why might the market price of " + o.name + of + " have moved? On " + m.source + " it is at " + pct(o.chance) + ", " + moved(o) + " (read " + day(m.read_at, true) + "). Say what is known and what is a guess." + tail) + '">Why did it move?</button>' : "");
      return (
        '<li class="mo-rank' + (i < 3 ? " r" + (i + 1) : "") + (own || o.result === "yes" ? " mine" : "") + '" style="--i:' + i + '"><details><summary>' +
        '<span class="mo-medal" aria-hidden="true">' + (i + 1) + '</span><span class="mo-name">' + h(o.name) + (own ? ' <em class="act-mine">' + ctx.icon("check") + " Your guess</em>" : "") + "</span>" + move + "<b>" + h(pct(o.chance)) + "</b>" +
        '<span class="mo-meter"><i style="width:' + width(o.chance) + '%"></i></span></summary><div class="mo-asks">' + asks + "</div></details></li>"
      );
    }).join("");
    var a = m.outcomes[0], b = m.outcomes[1];
    var compare = b ? '<button class="act-btn" data-ask="' + h("Compare " + a.name + " (" + pct(a.chance) + ") and " + b.name + " (" + pct(b.chance) + ")" + of + ", the two that lead by " + m.source + "'s market prices (read " + day(m.read_at, true) + "). These are market prices, not a forecast." + tail) + '">Compare the top two</button>' : "";
    return (
      '<ol class="mo-ranks" aria-label="' + h("Ranked by the market's price, read " + day(m.read_at, true)) + '">' + rows + "</ol>" +
      '<div class="mo-scale" aria-hidden="true"><span>0%</span><span>50%</span><span>100%</span></div>' +
      (m.more ? '<p class="act-note">And ' + h(m.more) + (m.more === 1 ? " more answer." : " more answers.") + "</p>" : "") +
      '<p class="act-note">Ranked by the market\'s price, read ' + when + ". Tap a name for questions to ask the chat.</p>" +
      '<div class="act-buttons">' + compare + '<button class="act-btn" data-act-call="get_markets">Read again</button></div>'
    );
  }
  function spread(m) {
    var b = m.bands;
    var peak = 0;
    b.forEach(function (x, i) { if (x.chance > b[peak].chance) peak = i; });
    var most = b[peak].chance || 1;
    return (
      '<div class="mo-number"><b>' + h(pct(b[peak].chance)) + "</b><span>" + h(b[peak].name) + '<small>Most likely</small></span></div>' +
      '<div class="mo-spread" role="img" aria-label="' + h(b.map(function (x) { return x.name + " " + pct(x.chance); }).join(", ")) + '">' +
      b.map(function (x, i) { return '<i class="' + (i === peak ? "peak" : "") + '" title="' + h(x.name + ": " + pct(x.chance)) + '" style="height:' + Math.max(2, Math.round((x.chance / most) * 100)) + '%"></i>'; }).join("") +
      '</div><div class="mo-ends"><span>' + h(b[0].name) + "</span><span>" + h(b[b.length - 1].name) + "</span></div>"
    );
  }
  function trend(m) {
    var p = m.trend || [];
    if (p.length < 2) return number(m) + '<p class="act-note">There are not enough days yet to draw a line.</p>';
    var from = p[0][0];
    var to = p[p.length - 1][0];
    var span = Math.max(1, from - to);
    var pts = p.map(function (x) { return [Math.round(((from - x[0]) / span) * 3000) / 10, Math.round((100 - x[1] * 100) * 10) / 10]; });
    var line = pts.map(function (x, i) { return (i ? "L" : "M") + x[0] + " " + x[1]; }).join("");
    var change = Math.round(p[p.length - 1][1] * 100) - Math.round(p[0][1] * 100);
    var said = change === 0 ? "The same as " + from + " days ago" : (change > 0 ? "Up " : "Down ") + Math.abs(change) + (Math.abs(change) === 1 ? " point" : " points") + " in " + span + " days";
    return (
      number(m) +
      '<svg class="mo-trend" viewBox="0 -4 300 108" preserveAspectRatio="none" role="img" aria-label="' + h(said) + '"><path class="half" d="M0 50L300 50"/><path class="fill" d="' + line + "L300 100L0 100Z" + '"/><path class="line" d="' + line + '"/></svg>' +
      '<div class="mo-ends"><span>' + from + " days ago: " + h(pct(p[0][1])) + "</span><span>" + h(said) + "</span></div>"
    );
  }
  function settled(m) {
    return '<div class="mo-settled">' + ctx.icon("check") + "<span><small>Settled " + h(day(m.settled_at)) + "</small><b>" + h(m.result) + "</b></span></div>" + (m.single ? '<p class="act-note">' + h(m.answer || m.lead.question) + "</p>" : "");
  }
  function ask(m, i) {
    var options = m.guess === "pick" ? m.order.map(function (n) { return [String(n), m.outcomes[n].name]; }) : [["yes", "Yes"], ["no", "No"]];
    return (
      '<p class="act-q">' + h(m.guess === "pick" ? "What do you expect?" : m.answer ? "Do you expect this: " + m.answer + "?" : m.lead.question) + '</p><div class="act-choices">' +
      options.map(function (o) { return '<button class="act-choice" data-act-ui="g' + i + ":" + o[0] + '">' + h(o[1]) + "</button>"; }).join("") +
      '</div><p class="act-note">Guess first, then see what the market expects. Just for you: your guess stays in this card, and there is nothing to win.</p>'
    );
  }
  function body(m, i) {
    var why = m.why ? '<p class="mo-why">' + h(m.why) + "</p>" : "";
    var button = m.button ? '<div class="act-buttons"><button class="act-btn primary" data-act-ui="f_about:' + h(kept(m.title)) + '" data-act-go="talk">' + h(m.button) + "</button></div>" : "";
    if (m.unavailable) return '<p class="act-note">The source did not answer just now, so there is no figure to show. Try again in a few minutes.</p>' + why + button;
    var mine = ctx.ui["g" + i];
    var guessing = m.guess && mine === undefined;
    var main = guessing ? ask(m, i) : m.status === "settled" ? settled(m) : m.display === "spread" ? spread(m) : m.display === "standings" ? standings(m, mine) : m.display === "bars" ? bars(m, mine) : m.display === "trend" ? trend(m) : number(m);
    if (!guessing && m.guess && mine !== undefined) {
      var said = m.guess === "pick" ? (m.outcomes[Number(mine)] || {}).name : mine === "yes" ? "Yes" : "No";
      main += '<p class="mo-guess">' + ctx.icon("check") + " Your guess: " + h(said) + (m.guess === "yes_no" && !m.single ? " (" + h(m.lead.name) + ")" : "") + "</p>";
    }
    var when = m.status === "settled" ? "" : m.status === "closed" ? " Trading has closed; the result is not in yet." : " Closes " + h(day(m.closes_at)) + ".";
    // The source's page shows the figure, so it waits for the guess.
    var page = m.url && !guessing ? '<button class="act-link" data-href="' + h(m.url) + '">See the source on ' + h(m.source) + "</button>" : "";
    var logo = m.logo ? '<span class="mo-logo"><img src="' + h(m.logo) + '" alt="" loading="lazy"></span>' : "";
    return main + why + button + '<div class="mo-from">' + logo + '<p class="mo-source">' + h(m.source) + ", read " + h(day(m.read_at, true)) + "." + when + "</p>" + page + "</div>";
  }
  function head(m, i) {
    if (m.unavailable) return "No figure now";
    if (m.status === "settled") return "Settled";
    if (m.guess && ctx.ui["g" + i] === undefined) return "Guess first";
    return m.lead ? pct(m.lead.chance) : "";
  }

  return (
    list.map(function (m, i) {
      var on = i === open || list.length === 1;
      var title = '<span class="mo-title"><b>' + h(m.title) + "</b>" + (m.subtitle ? "<small>" + h(m.subtitle) + "</small>" : "") + "</span>";
      return (
        '<section class="mo-market' + (on ? " on" : "") + '">' +
        (list.length === 1 ? '<div class="mo-head">' + title + "</div>" : '<button class="mo-head" aria-expanded="' + on + '" data-act-ui="m:' + (on ? -1 : i) + '">' + title + (on ? "" : '<span class="mo-lead">' + h(head(m, i)) + (m.lead && (m.answer || !m.single) && m.status === "open" && !(m.guess && ctx.ui["g" + i] === undefined) ? "<small>" + h(m.lead.name) + "</small>" : "") + "</span>") + "</button>") +
        (on ? '<div class="mo-body">' + body(m, i) + "</div>" : "") +
        "</section>"
      );
    }).join("") + '<p class="act-note">' + h(r.note) + "</p>"
  );
}
