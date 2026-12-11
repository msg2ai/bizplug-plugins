// Step by step: the business's steps as a list to tick off. Ticks are kept in ctx.ui only (this card, this chat);
// minutes are the business's own estimates, added up. A step's link opens through the card (data-href).
function render(ctx) {
  var h = ctx.h;
  var got = ctx.results.get_steps;
  if (!got) return '<p class="act-step-by-step-note">One moment…</p>';
  var rows = got.rows || [];
  if (!rows.length) return '<p class="act-step-by-step-note">No steps are published yet.</p>';
  var total = 0;
  var left = 0;
  var done = 0;
  rows.forEach(function (r, i) {
    var m = Number(r.minutes) || 0;
    total += m;
    if (ctx.ui["d" + i] === "1") done++;
    else left += m;
  });
  var pct = Math.round((done / rows.length) * 100);
  var head =
    '<div class="act-step-by-step-sum"><b>' + done + " of " + rows.length + " done</b>" +
    (total ? "<span>" + (done === rows.length ? "All done" : "About " + left + " of " + total + " minutes to go") + "</span>" : "") +
    '</div><div class="act-step-by-step-track"><i style="width:' + pct + '%"></i></div>';
  var list = rows
    .map(function (r, i) {
      var on = ctx.ui["d" + i] === "1";
      var link = /^https:\/\//.test(r.link || "") ? '<button class="act-step-by-step-open" data-href="' + h(r.link) + '">Open</button>' : "";
      return (
        '<div class="act-step-by-step-row' + (on ? " on" : "") + '">' +
        '<button class="act-step-by-step-tick" data-act-ui="d' + i + ":" + (on ? "" : "1") + '" aria-pressed="' + (on ? "true" : "false") + '" aria-label="' + (on ? "Not done: " : "Done: ") + h(r.step) + '">' + (on ? ctx.icon("check") : "<span>" + (i + 1) + "</span>") + "</button>" +
        "<div><b>" + h(r.step) + "</b>" + (Number(r.minutes) ? "<small>" + h(r.minutes) + " min</small>" : "") + (r.what ? "<p>" + h(r.what) + "</p>" : "") + "</div>" +
        link +
        "</div>"
      );
    })
    .join("");
  return head + '<div class="act-step-by-step-list">' + list + "</div>";
}
