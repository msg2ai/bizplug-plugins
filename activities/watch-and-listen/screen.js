// Watch and listen: the shelf. One tile per clip; a tap opens the ready-made player on that clip.
// A custom screen is one pure function from ctx to HTML, under the same rules as a menu layout.
function render(ctx) {
  var h = ctx.h;
  var got = ctx.results.get_clips;
  if (!got) return '<div class="act-watch-and-listen-empty">One moment…</div>';
  var tiles = got.clips
    .map(function (c, i) {
      var art = c.poster
        ? '<img src="' + h(c.poster) + '" alt="">'
        : '<span class="act-watch-and-listen-wave"><i></i><i></i><i></i><i></i><i></i></span>';
      return (
        // data-act-ui remembers which clip; data-act-go opens the player screen.
        '<button class="act-watch-and-listen-tile" data-act-ui="clip:' + i + ';play:" data-act-go="play">' +
        '<span class="act-watch-and-listen-art">' + art + '<span class="act-watch-and-listen-badge">' + ctx.icon(c.kind === "audio" ? "note" : "play") + "</span></span>" +
        "<b>" + h(c.title) + "</b>" +
        "<small>" + h(c.about || (c.kind === "audio" ? "Audio" : "Video")) + (c.chapters.length ? " · " + c.chapters.length + " chapters" : "") + "</small>" +
        "</button>"
      );
    })
    .join("");
  return '<div class="act-watch-and-listen-shelf">' + tiles + '</div><p class="act-watch-and-listen-note">Nothing plays until you tap.</p>';
}
