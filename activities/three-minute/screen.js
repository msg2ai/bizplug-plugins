// Go live in 3 minutes: one screen that follows the plug-in from the website read to a working answer in ChatGPT.
// Nothing is pressed here but the portal link and the ChatGPT link: every step is ticked from what the platform
// reports (get_live, asked again while the screen is open), and the clock runs from the start of the reading to the
// first tool ChatGPT ran on the new plug-in's test address. The proof shown is the platform's own record of those
// calls and the plug-in's menu as its test address gives it: no screenshot is taken of anyone's ChatGPT.
function render(ctx) {
  var h = ctx.h;
  var read = (ctx.results.get_setup && ctx.results.get_setup.result) || {};
  var saved = ctx.results.claim_setup || {};
  var st = ctx.results.get_live || {};
  var done = st.done || {};
  var live = st.live || null;
  var b = read.business || {};
  var c = read.content || { faqs: [], services: [], pages: [] };
  var t0 = Number(st.started_at) || 0;
  var t1 = Number(done.working) || 0;

  var clock = "";
  if (t0 && t1 > t0) {
    var s = Math.floor((t1 - t0) / 1000);
    var shown = Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
    clock = '<div class="act-three-minute-clock won">' + ctx.icon("check") + "<b>" + shown + "</b><span>" + (s <= 180 ? "3-minute challenge completed: live in ChatGPT in " + shown + "." : "Live in ChatGPT in " + shown + ".") + "</span></div>";
  } else if (t0) clock = '<div class="act-three-minute-clock"><b data-act-clock="' + h(t0) + '">0:00</b><span>The clock stops when ChatGPT first answers from your plug-in.</span></div>';

  var at = function (ms) {
    var d = new Date(Number(ms));
    return isNaN(d.getTime()) ? "" : ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
  };
  var found = [c.services.length ? c.services.length + " service" + (c.services.length === 1 ? "" : "s") : "", c.faqs.length ? c.faqs.length + " question" + (c.faqs.length === 1 ? "" : "s") : "", b.hours ? "opening hours" : ""].filter(Boolean);
  var portal = /^https:\/\//.test(st.start_url || "") ? st.start_url : /^https:\/\//.test(saved.claim_url || "") ? saved.claim_url : "";
  var started = Boolean(done.industry);
  var isTest = Boolean(done.test && live && live.test_url);
  var steps = [
    {
      on: Boolean(b.name),
      title: "Your website read",
      text: b.name ? b.name + (found.length ? ": " + found.join(", ") + " found" : ": no services or questions found that rules can read; your name and contact details go in") + (c.pages && c.pages.length ? " (" + (c.pages.length + 1) + " pages read)." : ".") : "",
    },
    {
      on: started,
      title: "Start your plug-in",
      text: started ? "Started in the BizPlug portal." : "Sign in to the BizPlug portal (or create your account) and press Start my plug-in. Everything is filled in." + (st.code || saved.code ? " Your code: " + (st.code || saved.code) + "." : ""),
      button: !started && portal ? '<button class="act-btn primary" data-href="' + h(portal) + '">Open the portal</button>' : "",
    },
    {
      on: isTest,
      title: "On its test address",
      text: isTest ? "Your plug-in's test address:" : started ? "Publishing to its test address…" : "Your plug-in goes onto its own test address as soon as it is started.",
      extra: isTest ? '<code class="act-three-minute-url">' + h(live.test_url) + "</code>" : "",
    },
    {
      on: Boolean(done.chatgpt),
      title: "Added in ChatGPT",
      text: done.chatgpt ? "ChatGPT reached your plug-in at " + at(done.chatgpt) + "." : "In ChatGPT, open Plugins, press Add and add your plug-in with its test address.",
      button: !done.chatgpt && isTest ? '<button class="act-btn" data-href="https://chatgpt.com/plugins">Open Plugins in ChatGPT</button>' : "",
    },
    {
      on: Boolean(done.working),
      title: "Working in ChatGPT",
      text: done.working ? "Your plug-in first answered in ChatGPT at " + at(done.working) + "." : done.chatgpt ? 'In a new chat, ask "' + (live && live.name ? live.name : b.name || "your plug-in") + ': show me the menu".' : "Once it is added, ask it something in a new chat.",
    },
  ];
  var next = -1;
  steps.forEach(function (x, i) { if (next < 0 && !x.on) next = i; });
  var list = steps
    .map(function (x, i) {
      return (
        '<div class="act-three-minute-row' + (x.on ? " on" : i === next ? " now" : "") + '">' +
        '<span class="act-three-minute-tick" role="img" aria-label="' + (x.on ? "Done: " : "To do: ") + h(x.title) + '">' + (x.on ? ctx.icon("check") : "<span>" + (i + 1) + "</span>") + "</span>" +
        "<div><b>" + h(x.title) + "</b>" + (x.text ? "<p>" + h(x.text) + "</p>" : "") + (x.extra || "") + (i === next && x.button ? '<div class="act-three-minute-act">' + x.button + "</div>" : "") + "</div></div>"
      );
    })
    .join("");

  // The proof: what BizPlug recorded of ChatGPT's calls, and the menu as the test address gives it.
  var proof = "";
  if (live && live.menu && live.menu.length) {
    proof =
      '<div class="act-three-minute-proof"><div class="act-three-minute-proof-head"><b>' + h(live.name) + "</b><small>" +
      (done.working ? "Working in ChatGPT since " + at(done.working) : done.chatgpt ? "Added in ChatGPT at " + at(done.chatgpt) : "On its test address") +
      "</small></div>" +
      live.menu.map(function (o) { return '<div class="act-three-minute-opt"><b>' + h(o.title) + "</b><small>" + h(o.description) + "</small></div>"; }).join("") +
      '<p class="act-three-minute-note">This is your plug-in’s menu as its test address answers it. The times come from BizPlug’s record of the calls ChatGPT made to it.</p></div>';
  }
  return clock + '<div class="act-three-minute-list">' + list + "</div>" + proof;
}
