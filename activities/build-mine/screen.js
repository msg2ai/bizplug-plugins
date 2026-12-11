// Build mine: the preview. It draws the visitor's own business as a BizPlug card, from what the page reader
// found on their home page and nothing else. A value the page did not state is not shown; it is listed.
function render(ctx) {
  var h = ctx.h;
  var got = ctx.results.get_build;
  var p = got && got.result;
  if (!p) return '<p class="act-build-mine-note">The preview is not ready yet.</p>';
  var b = p.business || {};
  var host = String(p.website || "").replace(/^https:\/\//, "");
  var all = p.industry ? [p.industry].concat(p.industry.alternatives || []) : [];
  var ind = all.filter(function (x) { return x.slug === ctx.ui.ind; })[0] || all[0] || null;
  var open = ctx.ui.open || "";
  var tint = p.colors && /^#[0-9a-fA-F]{3,8}$/.test(p.colors.main || "") ? ' style="--act-build-mine-tint:' + h(p.colors.main) + '"' : "";

  var logo = b.logo
    ? '<img class="act-build-mine-logo" src="' + h(b.logo) + '" alt="">'
    : '<span class="act-build-mine-logo act-build-mine-initial">' + h(String(b.name || "?").charAt(0).toUpperCase()) + "</span>";
  var head =
    '<div class="act-build-mine-head">' + logo + "<div><b>" + h(b.name) + "</b>" +
    (b.tagline ? "<small>" + h(b.tagline) + "</small>" : "") + "</div></div>" +
    (b.summary ? '<p class="act-build-mine-summary">' + h(b.summary) + "</p>" : "");

  // The menu: the industry's main function is locked until the business adds its data; the rest is real.
  function row(key, title, line, locked) {
    return (
      '<button class="act-build-mine-row' + (open === key ? " on" : "") + '" data-act-ui="open:' + (open === key ? "" : key) + '">' +
      "<span><b>" + h(title) + "</b><small>" + h(line) + "</small></span>" + (locked ? '<em>' + ctx.icon("lock") + " Locked</em>" : "") + "</button>"
    );
  }
  var contact = [["Email", b.email], ["Phone", b.phone], ["Address", b.address], ["Hours", b.hours]].filter(function (x) { return x[1]; });
  var panel = "";
  if (open === "main") {
    panel = '<div class="act-build-mine-panel"><b>' + h(ind ? ind.main : "Your main function") + '</b><p>Your customers do this from the chat once your plug-in knows your services, prices and open times. Add them in the portal to switch it on.</p></div>';
  } else if (open === "contact") {
    panel = '<div class="act-build-mine-panel">' + (contact.length ? contact.map(function (x) { return "<div><span>" + h(x[0]) + "</span>" + h(x[1]) + "</div>"; }).join("") : "<p>Your home page states no contact details.</p>") + "</div>";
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
    row("main", ind ? ind.main : "Your main function", ind ? ind.name : "Pick your industry in the portal", true) +
    row("contact", "Contact", contact.length + " of 4 details found on your home page", false) +
    row("found", "What we found", "Every value, and where on the page it came from", false) +
    "</div>" + panel;

  var others = all.filter(function (x) { return !ind || x.slug !== ind.slug; });
  var switcher = others.length
    ? ctx.ui.alt === "1"
      ? '<div class="act-build-mine-alts">' + others.map(function (x) { return '<button data-act-ui="ind:' + h(x.slug) + ';alt:">' + h(x.name) + "</button>"; }).join("") + "</div>"
      : '<button class="act-build-mine-link" data-act-ui="alt:1">Not your industry?</button>'
    : "";

  return (
    '<div class="act-build-mine-label">Preview · from ' + h(host) + " · nothing is published</div>" +
    '<div class="act-build-mine-frame"' + tint + ">" + head + menu + "</div>" + switcher
  );
}
