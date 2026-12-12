// Step by step: the business's steps as a list to tick off. Ticks are kept in ctx.ui only (this card, this chat);
// minutes are the business's own estimates, added up. A step's link opens through the card (data-href).
// Where the steps have minutes, a stopwatch runs: from Start (t0, kept with the runtime's {now}) to the last tick (t1).
// With a code saved in this chat (get_progress), nothing is pressed: the stopwatch runs from when the steps were first
// opened, a step whose "key" the platform reports as reached is ticked by itself, and the first step that is not done
// opens the address that carries the code.
function render(ctx) {
  var h = ctx.h;
  var got = ctx.results.get_steps;
  if (!got) return '<p class="act-step-by-step-note">One moment…</p>';
  var rows = got.rows || [];
  if (!rows.length) return '<p class="act-step-by-step-note">No steps are published yet.</p>';
  var prog = (!ctx.classic && ctx.results.get_progress) || {};
  var saved = typeof prog.code === "string" && prog.code ? prog : null;
  var reached = (saved && saved.done) || {};
  var auto = function (r) { return Boolean(r.key && reached[r.key]); };
  var isDone = function (r, i) { return auto(r) || ctx.ui["d" + i] === "1"; };
  var total = 0;
  var left = 0;
  var done = 0;
  var latest = 0;
  rows.forEach(function (r, i) {
    var m = Number(r.minutes) || 0;
    total += m;
    if (isDone(r, i)) done++;
    else left += m;
    if (auto(r) && Number(reached[r.key]) > latest) latest = Number(reached[r.key]);
  });
  var all = done === rows.length;
  var pct = Math.round((done / rows.length) * 100);
  var t0 = (saved && Number(saved.started_at)) || Number(ctx.ui.t0) || 0;
  var t1 = Number(ctx.ui.t1) || (all && latest > t0 ? latest : 0);
  var reset = saved ? "" : '<button class="act-step-by-step-reset" data-act-ui="t0:;t1:">Reset</button>';
  var timer = "";
  if (total && !ctx.classic) {
    if (!t0) timer = '<div class="act-step-by-step-timer"><button class="act-btn primary" data-act-ui="t0:{now}">Start</button><span>Press Start to start the timer.</span></div>';
    else if (all && t1 > t0) {
      var s = Math.floor((t1 - t0) / 1000);
      timer = '<div class="act-step-by-step-timer on">' + ctx.icon("check") + "<b>" + Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2) + "</b><span>All " + rows.length + " steps done in this time.</span>" + reset + "</div>";
    } else if (all) timer = '<div class="act-step-by-step-timer on">' + ctx.icon("check") + "<span>All " + rows.length + " steps done.</span>" + reset + "</div>";
    else timer = '<div class="act-step-by-step-timer on"><b data-act-clock="' + h(t0) + '">0:00</b><span>The steps take about ' + total + " minutes." + (saved ? " Steps you finish in the portal are ticked here by themselves." : "") + "</span>" + reset + "</div>";
  }
  var head =
    '<div class="act-step-by-step-sum"><b>' + done + " of " + rows.length + " done</b>" +
    (total ? "<span>" + (all ? "All done" : "About " + left + " of " + total + " minutes to go") + "</span>" : "") +
    '</div><div class="act-step-by-step-track"><i style="width:' + pct + '%"></i></div>';
  var next = -1;
  rows.forEach(function (r, i) { if (next < 0 && !isDone(r, i)) next = i; });
  var list = rows
    .map(function (r, i) {
      var on = isDone(r, i);
      // The step to do now opens the address with the code, until the code has started a plug-in.
      var href = saved && i === next && r.key && !reached.industry && /^https:\/\//.test(saved.start_url || "") ? saved.start_url : r.link || "";
      var link = /^https:\/\//.test(href) ? '<button class="act-step-by-step-open" data-href="' + h(href) + '">Open</button>' : "";
      var tick = auto(r)
        ? '<span class="act-step-by-step-tick" role="img" aria-label="Done: ' + h(r.step) + '">' + ctx.icon("check") + "</span>"
        : '<button class="act-step-by-step-tick" data-act-ui="d' + i + ":" + (on ? ";t1:" : "1" + (t0 && done === rows.length - 1 ? ";t1:{now}" : "")) + '" aria-pressed="' + (on ? "true" : "false") + '" aria-label="' + (on ? "Not done: " : "Done: ") + h(r.step) + '">' + (on ? ctx.icon("check") : "<span>" + (i + 1) + "</span>") + "</button>";
      return (
        '<div class="act-step-by-step-row' + (on ? " on" : "") + '">' + tick +
        "<div><b>" + h(r.step) + "</b>" + (Number(r.minutes) ? "<small>" + h(r.minutes) + " min</small>" : "") + (r.what ? "<p>" + h(r.what) + "</p>" : "") + "</div>" +
        link +
        "</div>"
      );
    })
    .join("");
  return timer + head + '<div class="act-step-by-step-list">' + list + "</div>";
}
