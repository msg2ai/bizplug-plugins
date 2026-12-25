// Diamond explorer: one drawn diamond that changes with every grade tapped, and the store's stones on the same drawing.
// Terms follow GIA's published scales. Sizes are typical and the drawing exaggerates, and says so.
function render(ctx) {
  var h = ctx.h;
  var got = ctx.results.explore_diamonds;
  if (!got) return '<div class="act-wait"><i></i><i></i><i></i></div>';
  var stones = got.rows || [];
  var ui = ctx.ui;

  var SHAPES = ["Round", "Oval", "Cushion", "Princess", "Emerald", "Pear", "Marquise"];
  var CARATS = ["0.5", "1", "1.5", "2", "3"];
  // Typical size in mm, length by width, at each of CARATS.
  var MM = {
    Round: [[5, 5], [6.3, 6.3], [7.3, 7.3], [8, 8], [9.3, 9.3]],
    Oval: [[6.5, 4.5], [8, 5.5], [9, 6.5], [10, 7], [11.5, 8]],
    Cushion: [[4.5, 4.5], [5.7, 5.7], [6.5, 6.5], [7.3, 7.3], [8.3, 8.3]],
    Princess: [[4.4, 4.4], [5.5, 5.5], [6.3, 6.3], [7, 7], [8, 8]],
    Emerald: [[5.5, 4], [7, 4.5], [8, 5.5], [8.5, 6], [9.7, 7]],
    Pear: [[7, 4.5], [9, 5.5], [10, 6.5], [11, 7], [13, 8]],
    Marquise: [[8, 4], [10.5, 5], [11.7, 6], [13, 6.5], [15, 7.5]]
  };
  var COLORS = "DEFGHIJKLMNOPQRSTUVWXYZ".split("");
  var CLARITY = ["FL", "IF", "VVS1", "VVS2", "VS1", "VS2", "SI1", "SI2", "I1", "I2", "I3"];
  var CUTS = ["Excellent", "Very Good", "Good", "Fair", "Poor"];
  var FLUOR = ["None", "Faint", "Medium", "Strong", "Very Strong"];
  var STEPS = [["shape", "Shape"], ["carat", "Carat"], ["color", "Color"], ["clarity", "Clarity"], ["cut", "Cut"], ["fluor", "Fluorescence"], ["origin", "Origin"]];

  var IDS = STEPS.map(function (s) { return s[0]; });

  function pick(list, v, d) { return list.indexOf(v) >= 0 ? v : d; }
  function specOf(r) {
    return { shape: pick(SHAPES, r.shape, "Round"), carat: Number(r.carat) || 1, color: String(r.color || "").toUpperCase(), clarity: r.clarity || "", cut: r.cut || "", fluor: r.fluorescence || "", origin: r.origin || "" };
  }
  var now = { shape: pick(SHAPES, ui.shape, "Round"), carat: Number(pick(CARATS, ui.carat, "1")), color: pick(COLORS, ui.color, "G"), clarity: pick(CLARITY, ui.clarity, "VS1"), cut: pick(CUTS, ui.cut, "Excellent"), fluor: pick(FLUOR, ui.fluor, "None"), origin: ui.origin === "lab" ? "Laboratory-grown" : "Natural" };

  /* ---- drawing ---- */
  function size(shape, ct) {
    var t = MM[shape], c = CARATS.map(Number), i = 0;
    while (i < c.length - 1 && c[i + 1] <= ct) i++;
    var k = Math.pow(ct / c[i], 1 / 3);
    if (i < c.length - 1 && ct > c[i]) {
      var f = (ct - c[i]) / (c[i + 1] - c[i]);
      return [t[i][0] + (t[i + 1][0] - t[i][0]) * f, t[i][1] + (t[i + 1][1] - t[i][1]) * f];
    }
    return [t[i][0] * k, t[i][1] * k];
  }
  // A point of the girdle at angle a, on a stone 200 tall.
  function edge(shape, a) {
    var c = Math.cos(a), s = Math.sin(a), n, r;
    if (shape === "Oval") return [70 * c, 100 * s];
    if (shape === "Cushion" || shape === "Princess") {
      n = shape === "Cushion" ? 3.2 : 14;
      r = 92 / Math.pow(Math.pow(Math.abs(c), n) + Math.pow(Math.abs(s), n), 1 / n);
      return [r * c, r * s];
    }
    if (shape === "Emerald") {
      r = Math.min(70 / Math.max(Math.abs(c), 0.001), 100 / Math.max(Math.abs(s), 0.001), 138 / (Math.abs(c) + Math.abs(s)));
      return [r * c, r * s];
    }
    if (shape === "Pear") return s > 0 ? [62 * c, 38 + 62 * s] : [62 * c * (1 - Math.pow(-s, 2.2) * 0.42) * Math.pow(1 - Math.pow(-s, 6), 0.7), 38 + 138 * s];
    if (shape === "Marquise") { r = Math.pow(Math.abs(s), 1.6); return [50 * (c < 0 ? -1 : 1) * Math.pow(Math.abs(c), 1.35) * (1 - r * 0.12), 100 * s]; }
    return [100 * c, 100 * s];
  }
  function mix(a, b, t) { return a.map(function (v, i) { return Math.round(v + (b[i] - v) * t); }); }
  function rgb(c) { return "rgb(" + c.join(",") + ")"; }
  function pts(list) { return list.map(function (p) { return p[0].toFixed(1) + "," + p[1].toFixed(1); }).join(" "); }

  function gem(s, uv) {
    var tone = Math.max(0, COLORS.indexOf(s.color)) / 22;
    var white = mix([250, 253, 255], [244, 214, 120], Math.pow(tone, 1.15) * 0.95);
    var dark = mix([44, 66, 98], [104, 76, 24], tone);
    var q = Math.max(0, CUTS.indexOf(s.cut));
    // A better cut has crisp contrast; a poorer one goes flat and grey.
    var spread = [1, 0.84, 0.62, 0.42, 0.28][q], flat = [0.2, 0.26, 0.36, 0.48, 0.6][q];
    var glow = Math.max(0, FLUOR.indexOf(s.fluor));
    function shade(v) {
      var t = Math.max(0, Math.min(1, flat + (v - 0.35) * spread));
      var c = mix(white, dark, t);
      if (uv) c = mix(mix([24, 22, 58], [44, 40, 92], 1 - v), [94, 150, 255], [0, 0.22, 0.45, 0.7, 0.92][glow] * (1 - v * 0.55));
      return rgb(c);
    }
    var out = "", i, k, cy = s.shape === "Pear" ? 24 : 0;
    function at(a, r) { var e = edge(s.shape, a); return [e[0] * r, cy + (e[1] - cy) * r]; }
    function poly(list, v) { out += '<polygon points="' + pts(list) + '" fill="' + shade(v) + '" stroke="' + (uv ? "rgba(160,180,255,.25)" : "rgba(255,255,255,.55)") + '" stroke-width=".7"/>'; }
    var TAU = Math.PI * 2;
    if (s.shape === "Emerald") {
      // Step cut: rings of long facets, like a hall of mirrors.
      var rings = [1, 0.84, 0.68, 0.52, 0.3];
      var corner = [[70, 68], [38, 100], [-38, 100], [-70, 68], [-70, -68], [-38, -100], [38, -100], [70, -68]];
      for (k = 0; k < rings.length - 1; k++) for (i = 0; i < 8; i++) {
        var a1 = corner[i], b1 = corner[(i + 1) % 8], o = rings[k], n = rings[k + 1];
        poly([[a1[0] * o, a1[1] * o], [b1[0] * o, b1[1] * o], [b1[0] * n, b1[1] * n], [a1[0] * n, a1[1] * n]], [0.1, 0.72, 0.28, 0.9, 0.2, 0.62, 0.06, 0.8][(i + k * 3) % 8]);
      }
      poly(corner.map(function (p) { return [p[0] * 0.3, p[1] * 0.3]; }), 0.18);
    } else {
      var N = 8, off = Math.PI / 8;
      for (i = 0; i < N; i++) {
        var a = off + (i * TAU) / N, st = TAU / N, m = a + st / 2, e = a + st;
        var A = at(a, 0.56), B = at(e, 0.56), M = at(m, 0.74);
        var steps = 5, rim = [], j;
        for (j = 0; j <= steps; j++) rim.push(at(m - (st / 2) * (j / steps), 1));
        poly([M].concat(rim), [0.18, 0.78, 0.4, 0.66][i % 4]);
        rim = [];
        for (j = 0; j <= steps; j++) rim.push(at(m + (st / 2) * (j / steps), 1));
        poly([M].concat(rim), [0.7, 0.12, 0.58, 0.3][i % 4]);
        poly([A, M, at(a, 1)], [0.35, 0.05][i % 2]);
        poly([B, M, at(e, 1)], [0.08, 0.5][i % 2]);
        poly([A, B, M], [0.55, 0.22, 0.75, 0.1][i % 4]);
      }
      // The pavilion's arrows, through the table.
      var table = [];
      for (i = 0; i < N; i++) table.push(at(off + (i * TAU) / N, 0.56));
      poly(table, 0.14);
      for (i = 0; i < N; i++) {
        var x = (i * TAU) / N;
        poly([[0, cy], at(x - 0.13, 0.36), at(x, 0.53), at(x + 0.13, 0.36)], i % 2 ? 0.86 : 0.7);
        poly([[0, cy], at(x + 0.13, 0.36), at(x + TAU / 16, 0.5), at(x + TAU / 8 - 0.13, 0.36)], 0.05);
      }
    }
    if (!uv) out += marks(s, at);
    return out;
  }
  // Inclusions, drawn large, the same for a grade every time.
  function marks(s, at) {
    var g = CLARITY.indexOf(s.clarity);
    if (g < 2) return "";
    var count = [0, 0, 1, 2, 3, 4, 6, 8, 11, 15, 20][g], big = [0, 0, 0.7, 0.9, 1.3, 1.7, 2.4, 3, 4, 5.2, 6.4][g], out = "", seed = 17;
    function rand() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    for (var i = 0; i < count; i++) {
      var p = at(rand() * Math.PI * 2, 0.12 + rand() * 0.6), r = big * (0.7 + rand() * 0.6);
      if (i % 3 === 2) out += '<path d="M' + p[0].toFixed(1) + " " + p[1].toFixed(1) + "l" + (r * 2.6).toFixed(1) + " " + (r * 1.2).toFixed(1) + "l" + (r * 1.8).toFixed(1) + " " + (-r * 1.6).toFixed(1) + '" fill="none" stroke="rgba(255,255,255,.95)" stroke-width="' + (0.6 + r * 0.28).toFixed(1) + '"/>';
      else out += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="' + r.toFixed(1) + '" fill="#1c222b" stroke="rgba(255,255,255,.6)" stroke-width=".5"/>';
    }
    return out;
  }
  function picture(s, uv, cls) {
    var say = [s.carat + " carat", s.shape, s.color && "color " + s.color, s.clarity && "clarity " + s.clarity].filter(Boolean).join(", ");
    return '<svg class="dx-gem ' + (cls || "") + '" viewBox="-112 -112 224 224" role="img" aria-label="' + h("Drawing: " + say) + '">' + gem(s, uv) + "</svg>";
  }
  // The stone to scale on a finger 17 mm wide.
  function finger(s) {
    var mm = size(s.shape, s.carat), k = 9, hgt = mm[0] * k, base = 200;
    return (
      '<svg class="dx-finger" viewBox="-100 -96 200 192" role="img" aria-label="' + h("About " + dims(s) + " on a finger 17 mm wide") + '">' +
      '<path d="M-76 -96H76V96H-76Z" fill="#dba98a"/><path d="M-76 -96H-58V96H-76Z" fill="#c8937a" opacity=".6"/><path d="M58 -96H76V96H58Z" fill="#c8937a" opacity=".6"/>' +
      '<path d="M-60 -74Q0 -66 60 -74M-52 -64Q0 -57 52 -64" fill="none" stroke="#b67f66" stroke-width="1.6" opacity=".7"/>' +
      '<path d="M-77 -7Q0 9 77 -7V7Q0 23 -77 7Z" fill="#d9dde3" stroke="#9aa3ae" stroke-width="1"/>' +
      '<g transform="translate(0 8) scale(' + (hgt / base).toFixed(3) + ')">' + gem(s, false) + "</g></svg>"
    );
  }
  function dims(s) {
    var mm = size(s.shape, s.carat);
    return Math.abs(mm[0] - mm[1]) < 0.05 ? mm[0].toFixed(1) + " mm across" : mm[0].toFixed(1) + " by " + mm[1].toFixed(1) + " mm";
  }
  // A round stone from the side, with a ray of light in it.
  function profile(cut) {
    var q = CUTS.indexOf(cut), depth = [74, 78, 88, 98, 52][q], leak = q >= 2;
    var ray = !leak ? "M-34 -92L-34 -30L-58 " + (depth * 0.42).toFixed(0) + "L50 " + (depth * 0.5).toFixed(0) + "L30 -30L38 -92" : q === 4 ? "M-30 -92L-30 -30L-44 20L-64 96" : "M-34 -92L-34 -30L-46 " + (depth * 0.52).toFixed(0) + "L44 " + (depth * 0.6).toFixed(0) + "L84 96";
    return (
      '<svg class="dx-side" viewBox="-124 -98 248 200" role="img" aria-label="' + h(leak ? "Side view: light leaves through the bottom or side" : "Side view: light comes back out of the top") + '">' +
      '<path class="body" d="M-56 -32H56L100 0L0 ' + depth + 'L-100 0Z"/><path class="line" d="M-100 0H100M-56 -32L-34 0L0 ' + depth + "L34 0L56 -32M-34 0L0 -32L34 0" + '"/>' +
      '<path class="ray' + (leak ? " leak" : "") + '" d="' + ray + '"/></svg>'
    );
  }

  /* ---- words ---- */
  function colorGroup(c) {
    var i = COLORS.indexOf(c);
    if (i < 0) return ["", ""];
    return i < 3 ? ["Colorless", "D, E and F are the top group. Telling them apart takes a trained grader and comparison stones."] :
      i < 7 ? ["Near colorless", "G to J. Most people see no color once the stone is set, more so in yellow or rose gold."] :
      i < 10 ? ["Faint", "K to M. A little warmth can show from the side, and more in a larger stone."] :
      i < 15 ? ["Very light", "N to R. The warmth is easier to see, face up as well."] : ["Light", "S to Z. The tint is plain to see. Beyond Z, a diamond is graded on a separate scale for fancy colors."];
  }
  var CLEAR = {
    FL: ["Flawless", "No inclusions and no blemishes visible to a skilled grader at 10x."],
    IF: ["Internally flawless", "No inclusions visible at 10x, only blemishes on the surface."],
    VVS: ["Very, very slightly included", "Tiny inclusions that even a skilled grader finds hard to see at 10x."],
    VS: ["Very slightly included", "Minor inclusions, from difficult to somewhat easy to see at 10x."],
    SI: ["Slightly included", "Inclusions a grader notices at 10x. Some can be seen without a loupe, so look at the stone itself."],
    I: ["Included", "Obvious inclusions at 10x, which can affect transparency and brilliance."]
  };
  function clear(c) { return CLEAR[c] || CLEAR[String(c).replace(/[123]$/, "")] || ["", ""]; }
  var CUTTEXT = {
    Excellent: "Proportions send most of the light back out of the top: bright, with crisp dark and light areas that move.",
    "Very Good": "Very close to Excellent. Most people need the two side by side to see a difference.",
    Good: "Still lively, but more light gets away through the bottom or the side.",
    Fair: "Noticeably less bright. A deep stone also hides weight where you cannot see it.",
    Poor: "Much of the light leaks out, so the stone can look dark or glassy."
  };
  var FLTEXT = {
    None: "No glow under long-wave ultraviolet light. Most diamonds are like this: about 25 to 35 in 100 glow at all.",
    Faint: "A glow so slight that it has no visible effect in normal light.",
    Medium: "A clear glow under ultraviolet light, nearly always blue. It is rarely noticed in daylight.",
    Strong: "A strong glow. In stones from about I to M, blue can make the stone look a little whiter in daylight. In D to H, some buyers prefer to avoid it.",
    "Very Strong": "The strongest level. Look at the stone in daylight before you decide. GIA found a hazy look linked to this in very few stones."
  };
  var SHTEXT = {
    Round: "The most common shape in jewelry, with 57 or 58 facets arranged for brightness. The only shape GIA gives a cut grade.",
    Oval: "Round's sparkle, stretched. It looks larger for its weight. Check for a dark bow-tie across the middle.",
    Cushion: "A soft square with rounded corners and broad flashes of light.",
    Princess: "A square with pointed corners. They need a protective setting.",
    Emerald: "A step cut: long, mirror-like facets instead of sparkle. Inclusions and color show more, so clarity matters more.",
    Pear: "One rounded end and one point. The point needs a claw.",
    Marquise: "Long, with two points. It covers the most finger for its weight. Check for a bow-tie across the middle."
  };

  /* ---- parts ---- */
  function chips(key, list, value, label) {
    return '<div class="dx-chips" role="group" aria-label="' + h(label) + '">' + list.map(function (v) {
      var val = v[0], on = val === value;
      return '<button class="dx-chip' + (on ? " on" : "") + '" aria-pressed="' + on + '" data-act-ui="' + key + ":" + h(val) + '">' + h(v[1]) + "</button>";
    }).join("") + "</div>";
  }
  function same(v) { return [v, v]; }
  function text(title, body) { return '<div class="dx-text"><h3>' + h(title) + "</h3><p>" + h(body) + "</p></div>"; }
  function tabs(on) {
    return '<div class="dx-tabs" role="group" aria-label="View">' + [["", "Learn"], ["stones", "Our stones (" + stones.length + ")"]].map(function (t) {
      return '<button class="' + (on === t[0] ? "on" : "") + '" aria-pressed="' + (on === t[0]) + '" data-act-ui="v:' + t[0] + ';s:;uv:">' + h(t[1]) + "</button>";
    }).join("") + "</div>";
  }
  function ask(r) {
    return '<button class="act-btn primary" data-act-ui="f_about:' + h(String(r.name + (r.price ? ", " + r.price : "")).replace(/;/g, ",")) + '" data-act-go="talk">Ask about this stone</button>';
  }
  var LISTED = "Price Shape Carat Color Clarity Cut Fluorescence Origin".split(" ");
  function facts(r) {
    return LISTED.map(function (k) { return k + " " + (r[k.toLowerCase()] || "not given"); }).join(", ");
  }
  function row(k, v, note) { return v ? '<div class="dx-row"><dt>' + h(k) + "</dt><dd><b>" + h(v) + "</b>" + (note ? "<span>" + h(note) + "</span>" : "") + "</dd></div>" : ""; }
  function line(r) { return [r.carat && r.carat + " ct", r.shape, r.color, r.clarity].filter(Boolean).join(" · "); }

  /* ---- learn ---- */
  function learn() {
    var step = pick(IDS, ui.step, "shape"), body = "", stage = "", uv = false, cap = "";
    if (step === "shape") {
      stage = picture(now);
      body = chips("shape", SHAPES.map(same), now.shape, "Shape") + text(now.shape, SHTEXT[now.shape]);
    } else if (step === "carat") {
      stage = finger(now);
      cap = "To scale, on a finger 17 mm wide.";
      body = chips("carat", CARATS.map(function (c) { return [c, c + " ct"]; }), String(now.carat), "Carat") + text("About " + dims(now), "Carat is weight, not size: one carat is 0.2 grams. Double the weight and the stone looks only about a quarter wider. Sizes here are typical; two stones of one weight can differ.");
    } else if (step === "color") {
      stage = picture(now);
      var g = colorGroup(now.color);
      cap = "The tint is drawn stronger than you would see it.";
      body = '<div class="dx-scale" role="group" aria-label="Color, D to Z">' + COLORS.map(function (c, i) { var on = c === now.color; return '<button class="' + (on ? "on" : "") + '" aria-pressed="' + on + '" aria-label="Color ' + c + '" style="--c:' + rgb(mix([250, 253, 255], [244, 214, 120], Math.pow(i / 22, 1.15) * 0.95)) + '" data-act-ui="color:' + c + '">' + c + "</button>"; }).join("") + "</div>" + text(now.color + ": " + g[0].toLowerCase(), g[1]);
    } else if (step === "clarity") {
      stage = picture(now);
      var c = clear(now.clarity);
      cap = "Marks are drawn large, as an example. Every stone's are different.";
      body = chips("clarity", CLARITY.map(same), now.clarity, "Clarity") + text(now.clarity + ": " + c[0].toLowerCase(), c[1]);
    } else if (step === "cut") {
      var rd = { shape: "Round", carat: now.carat, color: now.color, clarity: now.clarity, cut: now.cut, fluor: now.fluor };
      stage = '<div class="dx-pair">' + picture(rd) + profile(now.cut) + "</div>";
      cap = "Left, from above. Right, one ray of light seen from the side.";
      body = chips("cut", CUTS.map(same), now.cut, "Cut grade") + text(now.cut, CUTTEXT[now.cut] + " Cut is the grade that most changes how a diamond sparkles.") + '<p class="act-note">GIA grades cut on round brilliants only, D to Z. For other shapes, ask about polish, symmetry and proportions, and look at the stone.</p>';
    } else if (step === "fluor") {
      uv = ui.uv !== "0";
      stage = picture(now, uv);
      cap = uv ? "Under ultraviolet light." : "In daylight.";
      body = chips("fluor", FLUOR.map(same), now.fluor, "Fluorescence") + '<button class="act-btn dx-uv" aria-pressed="' + uv + '" data-act-ui="uv:' + (uv ? "0" : "1") + '">' + (uv ? "Switch to daylight" : "Switch on ultraviolet light") + "</button>" + text(now.fluor, FLTEXT[now.fluor]);
    } else {
      stage = picture(now);
      cap = "To the eye, the two look the same.";
      body = chips("origin", [["natural", "Natural"], ["lab", "Laboratory-grown"]], ui.origin === "lab" ? "lab" : "natural", "Origin") + (ui.origin === "lab" ? text("Laboratory-grown", "Real diamond, grown in weeks. Since October 2025, GIA describes these stones as Premium or Standard instead of using its color and clarity scales for natural diamonds. Other laboratories may differ. Telling one from a natural stone takes laboratory equipment.") : text("Natural", "Formed deep in the earth, over a billion years ago for most stones. A laboratory report states the origin and the grades. If the stone is inscribed, its number should match the report."));
    }
    var i = IDS.indexOf(step);
    var next = STEPS[i + 1];
    var like = stones.filter(function (r) { return r.shape === now.shape; }).length;
    return (
      '<div class="dx-steps" role="group" aria-label="Characteristic">' + STEPS.map(function (s) { return '<button class="' + (s[0] === step ? "on" : "") + '" aria-pressed="' + (s[0] === step) + '" data-act-ui="step:' + s[0] + '">' + s[1] + "</button>"; }).join("") + "</div>" +
      '<div class="dx-stage' + (uv ? " uv" : "") + '">' + stage + (cap ? "<small>" + h(cap) + "</small>" : "") + "</div>" + body +
      '<div class="act-buttons">' + (next ? '<button class="act-btn primary" data-act-ui="step:' + next[0] + '">Next: ' + next[1].toLowerCase() + "</button>" : "") +
      (stones.length ? '<button class="act-btn' + (next ? "" : " primary") + '" data-act-ui="v:stones;s:;only:' + (like ? now.shape : "") + '">' + (like ? "See our " + now.shape.toLowerCase() + (like === 1 ? " stone" : " stones") : "See our stones") + "</button>" : "") + "</div>" +
      '<button class="act-link" data-href="https://4cs.gia.edu/">Grading terms follow GIA. Read more on its site</button>'
    );
  }

  /* ---- the store's stones ---- */
  function list() {
    if (!stones.length) return '<p class="act-note">The store has not listed any stones yet.</p>';
    var kind = ui.only || "", has = SHAPES.filter(function (s) { return stones.some(function (r) { return r.shape === s; }); });
    var mine = String(ui.cmp || "").split(",").filter(Boolean);
    var cards = stones.map(function (r, i) {
      if (kind && r.shape !== kind) return "";
      var on = mine.indexOf(String(i)) >= 0;
      var then = on ? mine.filter(function (x) { return x !== String(i); }) : mine.concat(String(i)).slice(-2);
      return (
        '<div class="dx-card"><button class="dx-open" data-act-ui="s:' + i + ';uv:">' + picture(specOf(r)) + "<b>" + h(r.name) + "</b><span>" + h(line(r)) + "</span>" + (r.origin ? "<span>" + h(r.origin) + "</span>" : "") + (r.price ? "<em>" + h(r.price) + "</em>" : "") + "</button>" +
        '<button class="dx-cmp' + (on ? " on" : "") + '" aria-pressed="' + on + '" data-act-ui="cmp:' + then.join(",") + '">' + (on ? "Comparing" : "Compare") + "</button></div>"
      );
    }).join("");
    var two = mine.length === 2 && stones[mine[0]] && stones[mine[1]] ? compare(stones[mine[0]], stones[mine[1]]) : mine.length === 1 ? '<p class="act-note" role="status">Pick one more stone to compare.</p>' : "";
    return (has.length > 1 ? chips("only", [["", "All"]].concat(has.map(same)), kind, "Shape") : "") + two + '<div class="dx-grid">' + cards + "</div>";
  }
  function compare(a, b) {
    return (
      '<div class="dx-table"><table><thead><tr><td></td><th scope="col">' + picture(specOf(a)) + h(a.name) + '</th><th scope="col">' + picture(specOf(b)) + h(b.name) + "</th></tr></thead><tbody>" +
      '<tr><th scope="row">Size</th><td>' + h(dims(specOf(a))) + "</td><td>" + h(dims(specOf(b))) + "</td></tr>" +
      LISTED.map(function (k) { var x = a[k.toLowerCase()], y = b[k.toLowerCase()]; return x || y ? '<tr class="' + (x !== y ? "diff" : "") + '"><th scope="row">' + k + "</th><td>" + h(x || "Not listed") + "</td><td>" + h(y || "Not listed") + "</td></tr>" : ""; }).join("") +
      '</tbody></table></div><p class="act-note">Sizes are typical for the shape and weight. The laboratory report has the exact measurements.</p><button class="act-link" data-act-ui="cmp:">Clear the comparison</button>' + ctx.asks({ kind: "diamonds", name: a.name + " and " + b.name, facts: "first, " + facts(a) + "; second, " + facts(b) })
    );
  }
  function one(r) {
    var s = specOf(r), lab = /^lab/i.test(s.origin), glows = FLUOR.indexOf(s.fluor) > 0, uv = ui.uv === "1" && glows;
    return (
      '<button class="act-link" data-act-ui="s:;uv:">' + ctx.icon("back") + " All stones</button>" +
      '<div class="dx-stage' + (uv ? " uv" : "") + '"><div class="dx-pair">' + picture(s, uv) + finger(s) + "</div><small>" + (uv ? "Left, under ultraviolet light. " : "") + "Drawn from its grades, not a photo. On the finger, to scale.</small></div>" +
      '<div class="dx-title"><h3>' + h(r.name) + "</h3>" + (r.price ? "<b>" + h(r.price) + "</b>" : "") + "</div><dl>" +
      row("Shape", r.shape, "About " + dims(s)) + row("Carat", r.carat && r.carat + " ct") + row("Color", r.color, colorGroup(s.color)[0]) + row("Clarity", r.clarity, clear(s.clarity)[0]) + row("Cut", r.cut) +
      row("Fluorescence", r.fluorescence) + row("Origin", r.origin) + "</dl>" +
      (lab ? '<p class="act-note">Compare its price with other laboratory-grown stones: natural ones are priced very differently.</p>' : "") +
      '<div class="act-buttons">' + ask(r) + (glows ? '<button class="act-btn" data-act-ui="uv:' + (uv ? "" : "1") + '">' + (uv ? "Daylight" : "Ultraviolet light") + "</button>" : "") + (/^https:/.test(r.report || "") ? '<button class="act-btn" data-href="' + h(r.report) + '">Laboratory report</button>' : "") + "</div>" + ctx.asks({ kind: "diamond", name: r.name, facts: facts(r) })
    );
  }

  var v = ui.v === "stones" ? "stones" : "", open = v && ui.s !== undefined && ui.s !== "" ? stones[Number(ui.s)] : null;
  return tabs(v) + (open ? one(open) : v ? list() : learn());
}
