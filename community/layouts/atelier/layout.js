// Atelier: the Start here picture opens the page with the business's name over it and its request button on it; the other
// options with a picture follow as an uneven spread, those without one as quiet lines; the footer closes the page.
function render(ctx) {
  const h = ctx.h;
  const b = ctx.business;
  const opts = ctx.options;
  if (!opts.length) return "";
  const c = "lay-atelier-";
  const first = opts.filter((o) => o.start)[0] || opts[0];
  const book = opts.filter((o) => o.kind === "request" && o !== first)[0] || null;
  const rest = opts.filter((o) => o !== first && o !== book);
  // What a customer can try in the card (the business's activities) comes first, right under the opening picture.
  const shown = rest.filter((o) => o.image);
  const seen = shown.filter((o) => o.kind === "activity").concat(shown.filter((o) => o.kind !== "activity"));
  const lines = rest.filter((o) => !o.image);
  const arrow = '<span class="' + c + 'arr" aria-hidden="true">' + ctx.icon("arrow") + "</span>";

  const crest = b.logo ? '<img class="' + c + (b.logoWide ? "wide" : "logo") + '" src="' + h(b.logo) + '" alt="' + (b.logoWide ? h(b.name) : "") + '">' : "";
  const name = '<header class="' + c + 'name">' + crest + (b.logo && b.logoWide ? "" : "<h1>" + h(b.name) + "</h1>") + (b.subtitle ? "<p>" + h(b.subtitle) + "</p>" : "") + "</header>";
  const shot = first.image || b.banner;
  const open =
    '<section class="' + c + "open" + (shot ? "" : " " + c + "bare") + '">' + (shot ? '<img src="' + h(shot) + '" alt="">' : "") + name +
    '<div class="' + c + 'lead"><h2>' + h((book || first).title) + "</h2><p>" + h((book || first).description) + "</p>" +
    '<div class="' + c + 'go"><button class="' + c + 'main" data-open="' + first.index + '">' + h(first.title) + arrow + "</button></div></div></section>";

  // One wide picture, then pairs; a last one on its own is wide again.
  const plate = (o, i) => {
    const wide = i === 0 || (i === seen.length - 1 && i % 2 === 1);
    return (
      '<button class="' + c + "plate" + (wide ? " " + c + "full" : i % 2 === 0 ? " " + c + "low" : "") + '" data-open="' + o.index + '">' +
      '<span class="' + c + 'ph"><img src="' + h(o.image) + '" alt="" loading="lazy"></span>' +
      '<span class="' + c + 'cap"><b>' + h(o.title) + "</b><small>" + h(o.description) + "</small></span></button>"
    );
  };
  const line = (o) => '<button class="' + c + 'line" data-open="' + o.index + '"><span><b>' + h(o.title) + "</b><small>" + h(o.description) + "</small></span>" + arrow + "</button>";

  const ask = ctx.ask
    ? '<div class="' + c + 'ask"><input data-lay-filter type="search" autocomplete="off" aria-label="Ask a question" placeholder="' + h(first.example || "Ask a question") + '"><button data-lay-askbtn>Ask</button></div>'
    : "";
  const f = ctx.footer;
  const close = f
    ? '<footer class="' + c + 'close">' + (f.image ? '<img src="' + h(f.image) + '" alt="" loading="lazy">' : "") +
      (f.text ? "<p>" + h(f.text) + "</p>" : "") +
      (f.links.length ? "<div>" + f.links.map((l) => '<button data-href="' + h(l.url) + '">' + h(l.label) + "</button>").join("") + "</div>" : "") + "</footer>"
    : "";

  return open + (seen.length ? '<div class="' + c + 'spread">' + seen.map(plate).join("") + "</div>" : "") + ask + (lines.length ? '<nav class="' + c + 'lines">' + lines.map(line).join("") + "</nav>" : "") + close;
}
