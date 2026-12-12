// Build mine: the preview. It draws the visitor's own business as a BizPlug card, from what the page reader
// found on their home page and nothing else: the header, the standard buttons and a basic menu, with a contact
// form. None of them works yet: a tap says what it will do once the plug-in is live ("Coming soon"). A value the
// page did not state is not shown; it is listed.
function render(ctx) {
  var h = ctx.h;
  if (ctx.screen === "real") return real(ctx);
  var got = ctx.results.get_build;
  var p = got && got.result;
  if (!p) return '<p class="act-build-mine-note">The preview is not ready yet.</p>';
  var b = p.business || {};
  var host = String(p.website || "").replace(/^https:\/\//, "");
  var all = p.industry ? [p.industry].concat(p.industry.alternatives || []) : [];
  var ind = all.filter(function (x) { return x.slug === ctx.ui.ind; })[0] || all[0] || null;
  var open = ctx.ui.open || "";
  var tint = p.colors && /^#[0-9a-fA-F]{3,8}$/.test(p.colors.main || "") ? ' style="--act-build-mine-tint:' + h(p.colors.main) + '"' : "";
  var soon = function (what) {
    return '<div class="act-build-mine-panel act-build-mine-soon"><b>Coming soon</b><p>' + h(what) + " This works once your plug-in is live.</p></div>";
  };

  var logo = b.logo
    ? '<img class="act-build-mine-logo" src="' + h(b.logo) + '" alt="">'
    : '<span class="act-build-mine-logo act-build-mine-initial">' + h(String(b.name || "?").charAt(0).toUpperCase()) + "</span>";
  var head =
    '<div class="act-build-mine-head">' + logo + "<div><b>" + h(b.name) + "</b>" +
    (b.tagline ? "<small>" + h(b.tagline) + "</small>" : "") + "</div></div>" +
    (b.summary ? '<p class="act-build-mine-summary">' + h(b.summary) + "</p>" : "");

  // The standard buttons every plug-in card has, each only for what the home page states.
  var std = [["call", "Call", b.phone], ["email", "Email", b.email], ["web", "Website", host], ["map", "Directions", b.address]].filter(function (x) { return x[2]; });
  var chips = std.length
    ? '<div class="act-build-mine-chips">' + std.map(function (x) {
        return '<button class="act-build-mine-chip' + (open === x[0] ? " on" : "") + '" data-act-ui="open:' + (open === x[0] ? "" : x[0]) + '">' + h(x[1]) + "</button>";
      }).join("") + "</div>"
    : "";

  function row(key, title, line) {
    return (
      '<button class="act-build-mine-row' + (open === key ? " on" : "") + '" data-act-ui="open:' + (open === key ? "" : key) + '">' +
      "<span><b>" + h(title) + "</b><small>" + h(line) + "</small></span><em>Coming soon</em></button>"
    );
  }
  var panel = "";
  if (open === "call") panel = soon("Customers call " + b.phone + " from the chat with one tap.");
  else if (open === "email") panel = soon("Customers write to " + b.email + " from the chat.");
  else if (open === "web") panel = soon("Customers open " + host + " from the chat.");
  else if (open === "map") panel = soon("Customers get directions to " + b.address + ".");
  else if (open === "ask") panel = soon("Customers ask about your business and get answers from the information you publish.");
  else if (open === "main") panel = soon((ind ? ind.main : "Your main function") + ": customers do this from the chat once your plug-in knows your services, prices and open times.");
  else if (open === "contact") {
    panel =
      '<div class="act-build-mine-panel"><div class="act-build-mine-form">' +
      '<label>Name<input type="text" disabled placeholder="Your customer\'s name"></label>' +
      '<label>Email<input type="email" disabled placeholder="Their email"></label>' +
      '<label>Message<textarea rows="2" disabled placeholder="What they want to ask"></textarea></label>' +
      '<span class="act-build-mine-send">Send</span></div>' +
      "<p><b>Coming soon.</b> Customers send this form to " + h(b.email || b.name) + " from the chat, once your plug-in is live. Nothing is sent from this preview.</p></div>";
  } else if (open === "found") {
    var keys = ["name", "tagline", "summary", "email", "phone", "address", "hours", "logo"].filter(function (k) { return b[k]; });
    panel =
      '<div class="act-build-mine-panel">' +
      keys.map(function (k) { return "<div><span>" + h(k) + " · from " + h((p.sources || {})[k] || "the page") + "</span>" + h(k === "logo" ? "found" : b[k]) + "</div>"; }).join("") +
      (p.missing && p.missing.length ? "<p>Not on your home page: " + h(p.missing.join(", ")) + ". Nothing is made up; add these in the portal.</p>" : "") +
      "</div>";
  }
  var menu =
    '<div class="act-build-mine-menu">' +
    row("ask", "Ask a question", "About " + (b.name || "your business")) +
    row("main", ind ? ind.main : "Your main function", ind ? ind.name : "Pick your industry in the portal") +
    row("contact", "Contact us", "A short form to your inbox") +
    '<button class="act-build-mine-row act-build-mine-found' + (open === "found" ? " on" : "") + '" data-act-ui="open:' + (open === "found" ? "" : "found") + '"><span><b>What we found</b><small>Every value, and where on the page it came from</small></span></button>' +
    "</div>";

  var others = all.filter(function (x) { return !ind || x.slug !== ind.slug; });
  var switcher = others.length
    ? ctx.ui.alt === "1"
      ? '<div class="act-build-mine-alts">' + others.map(function (x) { return '<button data-act-ui="ind:' + h(x.slug) + ';alt:">' + h(x.name) + "</button>"; }).join("") + "</div>"
      : '<button class="act-build-mine-link" data-act-ui="alt:1">Not your industry?</button>'
    : "";

  // Saved by the card itself when the build was ready: the code that starts their plug-in in the portal.
  var kept = ctx.results.claim_build;
  var savedLine = !ctx.classic && kept && kept.code ? '<div class="act-build-mine-saved">' + ctx.icon("check") + "<span>Saved for " + h(kept.expires_in_days || 7) + " days · your code <b>" + h(kept.code) + "</b></span></div>" : "";
  return (
    savedLine +
    '<div class="act-build-mine-label">Preview · from ' + h(host) + " · nothing is published</div>" +
    '<div class="act-build-mine-frame"' + tint + ">" + head + chips + menu + panel + "</div>" + switcher
  );
}

// Make it real: the code that starts their plug-in in the portal, and the 30-minute challenge after it.
function real(ctx) {
  var h = ctx.h;
  var c = ctx.results.claim_build || {};
  if (!c.code) return '<p class="act-build-mine-note">The code is not ready yet.</p>';
  var steps = [
    ["Sign in", "Open the BizPlug portal and sign in with your email and password. New here? Create your account there first."],
    ["Enter your code", "Your plug-in starts from this preview, with your name, description, contact details and industry, and is published to its own test address at once."],
    ["Try it in ChatGPT and Claude", "Copy its test address on your plug-in's page. In ChatGPT open Plugins and press Add; in Claude add a custom connector with the same address."],
    ["Send your data", "Your services, prices and open times, with the templates on your plug-in's page. Request a test deploy and BizPlug publishes them to your test address."],
    ["Go live", "Request production when you are happy with it."],
  ];
  return (
    '<div class="act-build-mine-code"><span>Your code</span><b>' + h(c.code) + "</b><small>It works once, for " + h(c.expires_in_days || 7) + " days.</small></div>" +
    '<p class="act-build-mine-summary">The next challenge takes about 30 minutes: from this preview to a plug-in on a test address you try in ChatGPT and Claude, then to one your customers use.</p>' +
    '<ol class="act-build-mine-steps">' +
    steps.map(function (s) { return "<li><b>" + h(s[0]) + "</b><small>" + h(s[1]) + "</small></li>"; }).join("") +
    "</ol>"
  );
}
