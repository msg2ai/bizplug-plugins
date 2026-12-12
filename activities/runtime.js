// The activity runtime: how the card draws an activity's screens and what it does when people tap. This is
// the open reference for the screens every activity can use without code (choices, bars, questions, score,
// player, form, steps-timer) and for the attributes a custom screen.js may put in its HTML:
//
//   data-act-go="<screen>"       open another of the activity's screens
//   data-act-call="<tool>"       call one of the activity's tools; with data-act-args='{"k":"v"}' for fixed
//                                inputs, data-act-form to send the inputs of the nearest [data-act-fields],
//                                and data-act-then="<screen>" to open a screen once it has answered
//   data-act-ui="key:value"      keep a small value for the screen (a tab, the open clip) and draw again;
//                                the value {now} keeps the time of the tap, in milliseconds;
//   data-act-clock="1765432100000"  a running clock: the runtime writes the minutes and seconds since that time
//                                (a value kept with {now}) into the element, every second;
//                                several with ";", an empty value clears it
//   data-act-seek="<seconds>"    jump the clip that is playing to that time
//   data-href="https://..."      open an address (with the host's permission)
//   data-ask="<text>"            send the text to the chat as the customer's question
//
// render(state) is a pure function from the state to an HTML string, so it also runs in Node: the checker and
// the pictures use it. mount() adds the taps, the tool calls, the timer and the sound.
(function (root) {
  "use strict";

  function h(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function at(obj, path) {
    return String(path).split(".").reduce(function (o, k) {
      return o && typeof o === "object" ? o[k] : undefined;
    }, obj);
  }
  // "Built in {_card.seconds} seconds" with values from the tools' results.
  function fill(text, results) {
    return String(text || "").replace(/\{([a-z0-9_.]+)\}/gi, function (_, p) {
      var v = at(results, p);
      return v === undefined || v === null ? "" : String(v);
    });
  }
  // What a custom screen returns is HTML from a contributor: scripts, frames, forms, styles and handlers go.
  function clean(html) {
    return String(html || "")
      .replace(/<\s*(script|iframe|object|embed|form|style|link|meta)\b[\s\S]*?(<\/\s*\1\s*>|$)/gi, "")
      .replace(/<\s*\/?\s*(script|iframe|object|embed|form|style|link|meta)\b[^>]*>/gi, "")
      .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/javascript:/gi, "");
  }
  function screenOf(activity, id) {
    return (activity.screens || []).filter(function (s) { return s.id === id; })[0] || null;
  }
  // The result a screen draws: the first of its `use` tools that has answered.
  function used(sc, results) {
    var names = [].concat(sc.use || sc.load || []);
    for (var i = 0; i < names.length; i++) if (results[names[i]]) return results[names[i]];
    return null;
  }
  var ICON = {
    back: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4l-6 6 6 6"/></svg>',
    check: '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10.5l4 4 8-9"/></svg>',
    play: '<svg viewBox="0 0 20 20" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M6 3.5v13l11-6.5z"/></svg>',
    lock: '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><rect x="4" y="9" width="12" height="8" rx="2"/><path d="M7 9V6.5a3 3 0 016 0V9"/></svg>',
    note: '<svg viewBox="0 0 20 20" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 15V4l8-1.5V13"/><circle cx="5.5" cy="15" r="2.5"/><circle cx="13.5" cy="13" r="2.5"/></svg>',
  };
  function clock(seconds) {
    var s = Math.max(0, Math.floor(seconds));
    return Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
  }

  // ---- The ready-made screens ----

  var KINDS = {
    choices: function (sc, st) {
      var r = used(sc, st.results);
      if (!r) return wait();
      return (
        '<p class="act-q">' + h(r.question) + "</p>" +
        '<div class="act-choices">' +
        (r.choices || []).map(function (c, i) {
          return '<button class="act-choice" data-act-call="' + h(sc.pick) + "\" data-act-args='" + h(JSON.stringify({ choice: i })) + "'" + (sc.then ? ' data-act-then="' + h(sc.then) + '"' : "") + ">" + h(c) + "</button>";
        }).join("") +
        "</div>"
      );
    },
    bars: function (sc, st) {
      var r = used(sc, st.results);
      if (!r || !r.totals) return wait();
      var total = r.total || 0;
      return (
        '<p class="act-q">' + h(r.question) + "</p>" +
        '<div class="act-bars">' +
        r.choices.map(function (c, i) {
          var pct = total ? Math.round((r.totals[i] / total) * 100) : 0;
          return (
            '<div class="act-bar' + (r.voted === i ? " mine" : "") + '"><div class="act-bar-top"><span>' + h(c) + (r.voted === i ? ' <em class="act-mine">' + ICON.check + " Your answer</em>" : "") + "</span><b>" + pct + '%</b></div><div class="act-track"><i style="width:' + pct + '%"></i></div></div>'
          );
        }).join("") +
        '</div><p class="act-note">' + total + (total === 1 ? " answer" : " answers") + (r.closed ? " · this poll is closed" : "") + "</p>"
      );
    },
    questions: function (sc, st) {
      var r = used(sc, st.results);
      if (!r) return wait();
      var qs = r.questions || [];
      var i = Math.min(Number(st.ui.q || 0), qs.length - 1);
      var q = qs[i];
      if (!q) return '<p class="act-note">There are no questions yet.</p>';
      var last = i === qs.length - 1;
      return (
        '<div class="act-progress"><span>Question ' + (i + 1) + " of " + qs.length + '</span><div class="act-track"><i style="width:' + Math.round((i / qs.length) * 100) + '%"></i></div></div>' +
        '<p class="act-q">' + h(q.text) + "</p>" +
        '<div class="act-choices">' +
        (r.scale || []).map(function (s) {
          var ui = "a_" + q.id + ":" + s.value + (last ? "" : ";q:" + (i + 1));
          return '<button class="act-choice' + (String(st.ui["a_" + q.id]) === String(s.value) ? " on" : "") + '" data-act-ui="' + h(ui) + '"' + (last ? ' data-act-call="' + h(sc.submit) + '" data-act-answers' + (sc.then ? ' data-act-then="' + h(sc.then) + '"' : "") : "") + ">" + h(s.label) + "</button>";
        }).join("") +
        "</div>" +
        (i > 0 ? '<button class="act-link" data-act-ui="q:' + (i - 1) + '">' + ICON.back + " Previous question</button>" : "")
      );
    },
    score: function (sc, st) {
      var r = used(sc, st.results);
      if (!r) return wait();
      var turn = Math.round((r.score / 100) * 283);
      return (
        '<div class="act-score"><svg viewBox="0 0 100 100" width="132" height="132" role="img" aria-label="' + h(r.score) + ' out of 100"><circle cx="50" cy="50" r="45" fill="none" stroke="var(--line)" stroke-width="8"/><circle cx="50" cy="50" r="45" fill="none" stroke="var(--a2)" stroke-width="8" stroke-linecap="round" stroke-dasharray="' + turn + ' 283" transform="rotate(-90 50 50)"/><text x="50" y="57" text-anchor="middle" font-size="26" font-weight="700" fill="currentColor">' + h(r.score) + "</text></svg>" +
        '<div><div class="act-band">' + h(r.band) + '</div><p class="act-text">' + h(r.text) + "</p></div></div>" +
        (r.weakest && r.weakest.length ? '<div class="act-list"><div class="act-kicker">Where to start</div>' + r.weakest.map(function (w) { return "<div>" + h(w) + "</div>"; }).join("") + "</div>" : "")
      );
    },
    player: function (sc, st) {
      var r = used(sc, st.results);
      if (!r) return wait();
      var clips = r.clips || [];
      if (!clips.length) return '<p class="act-note">Nothing to play yet.</p>';
      var open = st.ui.clip !== undefined && st.ui.clip !== "" ? Number(st.ui.clip) : clips.length === 1 ? 0 : -1;
      if (open < 0 || !clips[open]) {
        return (
          '<div class="act-clips">' +
          clips.map(function (c, i) {
            return '<button class="act-clip" data-act-ui="clip:' + i + '"><span class="act-clip-ic">' + (c.kind === "audio" ? ICON.note : ICON.play) + "</span><span><b>" + h(c.title) + "</b><small>" + h(c.about || (c.kind === "audio" ? "Audio" : "Video")) + "</small></span></button>";
          }).join("") +
          "</div>"
        );
      }
      var c = clips[open];
      var stage;
      // Nothing loads and nothing sounds until the person taps Play.
      if (st.ui.play !== "1") {
        stage = '<button class="act-stage ' + h(c.kind) + '" data-act-ui="play:1" aria-label="Play ' + h(c.title) + '">' + (c.poster ? '<img src="' + h(c.poster) + '" alt="">' : "") + '<span class="act-playbtn">' + (c.kind === "audio" ? ICON.note : ICON.play) + "</span></button>";
      } else if (c.kind === "youtube") {
        stage = '<div class="act-stage youtube" data-act-youtube="' + h(c.youtube) + '"></div>';
      } else if (c.kind === "audio") {
        stage = '<div class="act-stage audio on"><audio data-act-media controls autoplay src="' + h(c.src) + '"></audio></div>';
      } else {
        stage = '<div class="act-stage video on"><video data-act-media controls autoplay playsinline src="' + h(c.src) + '"' + (c.poster ? ' poster="' + h(c.poster) + '"' : "") + "></video></div>";
      }
      return (
        stage +
        '<div class="act-clip-title"><b>' + h(c.title) + "</b>" + (c.about ? "<small>" + h(c.about) + "</small>" : "") + "</div>" +
        (c.chapters && c.chapters.length
          ? '<div class="act-chapters">' + c.chapters.map(function (ch) { return '<button class="act-chapter" data-act-seek="' + ch.t + '"><span>' + clock(ch.t) + "</span>" + h(ch.label) + "</button>"; }).join("") + "</div>"
          : "") +
        (c.kind === "youtube" ? '<button class="act-link" data-href="' + h(c.url) + '">Open on YouTube</button>' : "") +
        (clips.length > 1 ? '<button class="act-link" data-act-ui="clip:;play:">' + ICON.back + " All clips</button>" : "")
      );
    },
    form: function (sc, st) {
      return (
        '<div class="act-fields" data-act-fields>' +
        (sc.fields || []).map(function (f) {
          var id = "act-f-" + h(f.key);
          var common = ' id="' + id + '" name="' + h(f.key) + '"' + (f.required ? " required" : "") + ' placeholder="' + h(f.placeholder || "") + '"';
          var value = st.ui["f_" + f.key] || "";
          return '<label for="' + id + '">' + h(f.label || f.key) + (f.required ? "" : " <small>optional</small>") + "</label>" + (f.type === "longtext" ? "<textarea" + common + ' rows="3">' + h(value) + "</textarea>" : "<input" + common + ' type="' + (f.type === "email" ? "email" : f.type === "number" ? "number" : "text") + '" value="' + h(value) + '">');
        }).join("") +
        '<button class="act-btn primary" data-act-call="' + h(sc.submit) + '" data-act-form' + formArgs(sc, st) + (sc.then ? ' data-act-then="' + h(sc.then) + '"' : "") + ">" + h(sc.submitLabel || "Continue") + "</button></div>"
      );
    },
    "steps-timer": function (sc, st) {
      var started = st.results[sc.start] || {};
      var now = st.results[sc.status] || started;
      var steps = now.steps || started.steps || [];
      var limit = started.limit_seconds;
      var firstOpen = steps.map(function (s) { return s.done; }).indexOf(false);
      return (
        '<div class="act-timer"><span data-act-timer' + (limit ? ' data-limit="' + h(limit) + '"' : "") + ">" + h(st.seconds || "0.0") + '</span><small>seconds' + (limit ? " · goal: " + h(limit) : "") + "</small></div>" +
        '<div class="act-steps">' +
        steps.map(function (s, i) {
          return '<div class="act-step' + (s.done ? " done" : i === firstOpen ? " now" : "") + '"><span class="act-dot">' + (s.done ? ICON.check : "") + "</span>" + h(s.name) + "</div>";
        }).join("") +
        "</div>"
      );
    },
    // A plain screen: its title, text and buttons say everything.
    note: function () {
      return "";
    },
    custom: function (sc, st) {
      if (!st.custom) return '<p class="act-note">This screen needs the activity\'s screen.js.</p>';
      // data-act-fresh is there only the first time a screen is drawn, so an entrance animation does not replay on every tap.
      return '<div class="act-' + h(st.activity.id) + '"' + (st.fresh ? " data-act-fresh" : "") + ">" + clean(st.custom({ screen: sc.id, results: st.results, ui: st.ui, business: st.business, mode: st.mode, classic: Boolean(st.activity.classic), h: h, fill: function (t) { return fill(t, st.results); }, icon: function (n) { return ICON[n] || ""; } })) + "</div>";
    },
  };
  // A form's fixed values sent with what the person typed, e.g. {"seconds": "{_card.exact}"}, filled from the results.
  function formArgs(sc, st) {
    if (!sc.args) return "";
    var a = {};
    Object.keys(sc.args).forEach(function (k) { a[k] = fill(sc.args[k], st.results); });
    return " data-act-args='" + h(JSON.stringify(a)) + "'";
  }
  function wait() {
    return '<div class="act-wait"><i></i><i></i><i></i></div>';
  }

  function buttons(list, st) {
    return (list || []).map(function (b) {
      var href = b.href ? fill(b.href, st.results) : "";
      // An https address only; the playground on your own computer is the one exception.
      if (b.href && !/^(https:\/\/|http:\/\/localhost[:/])/.test(href)) return "";
      var a = href ? ' data-href="' + h(href) + '"' : "";
      if (b.go) a += ' data-act-go="' + h(b.go) + '"';
      if (b.call) a += ' data-act-call="' + h(b.call) + '"' + (b.args ? " data-act-args='" + h(JSON.stringify(b.args)) + "'" : "") + (b.then ? ' data-act-then="' + h(b.then) + '"' : "");
      if (b.ask) a += ' data-ask="' + h(fill(b.ask, st.results)) + '"';
      return '<button class="act-btn' + (b.primary ? " primary" : "") + '"' + a + ">" + h(fill(b.label, st.results)) + "</button>";
    }).join("");
  }

  // A screen's badge, e.g. "Challenge completed in {_card.won} seconds": drawn only when every {value} in it is there.
  function badge(sc, st) {
    if (!sc.badge || st.activity.classic) return "";
    var missing = false;
    String(sc.badge).replace(/\{([a-z0-9_.]+)\}/gi, function (_, p) {
      var v = at(st.results, p);
      if (v === undefined || v === null || v === "") missing = true;
      return "";
    });
    return missing ? "" : '<div class="act-badge">' + ICON.check + "<span>" + h(fill(sc.badge, st.results)) + "</span></div>";
  }

  /** The whole activity card for one state, as HTML. */
  function render(st) {
    var a = st.activity;
    var sc = screenOf(a, st.screen || a.start);
    if (!sc) return '<div class="act"><p class="act-error">This activity has no screen "' + h(st.screen) + '".</p></div>';
    var body;
    if (st.confirm) {
      body =
        '<p class="act-q">Send this to ' + h(st.confirm.to || st.business.name) + '?</p><div class="act-summary">' +
        (st.confirm.summary || []).map(function (x) { return "<div><span>" + h(x.label) + "</span><b>" + h(x.value) + "</b></div>"; }).join("") +
        '</div><p class="act-note">Nothing is sent until you press Send.</p><div class="act-buttons"><button class="act-btn primary" data-act-confirm>Send</button><button class="act-btn" data-act-cancel>Not now</button></div>';
    } else {
      body = (sc.text ? '<p class="act-text">' + h(fill(sc.text, st.results)) + "</p>" : "") + (KINDS[sc.kind] ? KINDS[sc.kind](sc, st) : '<p class="act-error">Unknown screen kind "' + h(sc.kind) + '".</p>');
      var b = buttons(sc.buttons, st);
      if (b) body += '<div class="act-buttons">' + b + "</div>";
    }
    return (
      '<div class="act' + (st.busy ? " busy" : "") + '" data-screen="' + h(sc.id) + '">' +
      '<div class="act-head">' + (sc.id !== a.start ? '<button class="act-back" data-act-go="' + h(a.start) + '" aria-label="Back to the start">' + ICON.back + "</button>" : "") +
      '<div><div class="act-kicker">' + h(st.business.name) + "</div><h2>" + h(fill(sc.title || a.menu.title || a.name, st.results)) + "</h2></div></div>" +
      (st.confirm ? "" : badge(sc, st)) +
      (st.error ? '<p class="act-error" role="alert">' + h(st.error) + "</p>" : "") +
      body +
      "</div>"
    );
  }

  // ---- In the browser: taps, tool calls, the timer and the sound ----

  var REASONS = { unreachable: "We could not reach that website.", blocked_by_site: "That website asks robots not to read it.", not_a_web_page: "That address is not a web page.", not_https: "Give a website address that starts with https.", private_address: "Give a public website address.", too_large: "That page is too large to read.", needs_name: "That page does not state a business name.", too_many_today: "Too many builds today. Try again tomorrow." };

  function mount(el, opts) {
    var st = { activity: opts.activity, business: opts.business || { name: "" }, mode: opts.mode || "dark", custom: opts.custom || null, screen: opts.activity.start, results: {}, ui: {}, error: "", confirm: null, busy: false, seconds: "0.0" };
    var startedAt = 0;
    var pollTimer = null;
    var tick = null;
    var refreshTimer = null;
    var onShow = null;
    var audio = null;

    function draw() {
      // A clip that is playing is left alone when the card draws again for something else.
      var playing = el.querySelector("[data-act-media], [data-act-youtube] iframe");
      if (playing && st.ui.play === "1" && st.keepStage) { st.keepStage = false; return; }
      st.fresh = st.screen !== st.drawn;
      st.drawn = st.screen;
      el.innerHTML = render(st);
      var yt = el.querySelector("[data-act-youtube]");
      if (yt && opts.youtube !== false) {
        var f = document.createElement("iframe");
        f.title = "YouTube video";
        f.allow = "autoplay; encrypted-media; picture-in-picture";
        f.referrerPolicy = "strict-origin-when-cross-origin";
        f.src = "https://www.youtube-nocookie.com/embed/" + yt.getAttribute("data-act-youtube") + "?playsinline=1&rel=0&autoplay=1";
        yt.appendChild(f);
      }
      clocks();
      if (opts.onDraw) opts.onDraw(st);
    }
    // A stopwatch a screen started with {now}: its element shows the minutes and seconds since then.
    function clocks() {
      [].forEach.call(el.querySelectorAll("[data-act-clock]"), function (c) {
        var from = Number(c.getAttribute("data-act-clock"));
        if (from > 0) c.textContent = clock((Date.now() - from) / 1000);
      });
    }
    var clockTick = setInterval(function () {
      if (el.isConnected === false) return clearInterval(clockTick);
      clocks();
    }, 1000);
    async function call(tool, args) {
      st.busy = true;
      st.error = "";
      var r;
      try {
        r = await opts.call(tool, args || {});
      } catch (e) {
        r = { error: String((e && e.message) || e) };
      }
      st.busy = false;
      if (!r || r.error) {
        st.error = (r && r.error) || "That did not work. Try again.";
        return null;
      }
      st.results[tool] = r;
      var t = st.activity.tools.filter(function (x) { return x.name === tool; })[0];
      if (t && t.capability === "job" && t.op === "start") {
        startedAt = Date.now();
        st.seconds = "0.0";
      }
      return r;
    }
    function stop() {
      if (pollTimer) clearTimeout(pollTimer);
      if (tick) clearInterval(tick);
      if (refreshTimer) clearInterval(refreshTimer);
      if (onShow) document.removeEventListener("visibilitychange", onShow);
      pollTimer = tick = refreshTimer = onShow = null;
    }
    // A screen's refresh: its tool again, quietly, while the screen is open and the chat is in view, and at once when
    // the person comes back to it. The screen is drawn again only when the answer changed.
    function watch(sc) {
      var name = sc.refresh.tool;
      var asking = false;
      var ask = async function () {
        if (asking || st.screen !== sc.id || document.hidden || el.isConnected === false) return;
        asking = true;
        var r = null;
        try { r = await opts.call(name, {}); } catch (e) { r = null; }
        asking = false;
        if (!r || r.error || st.screen !== sc.id) return;
        var same = JSON.stringify(r) === JSON.stringify(st.results[name]);
        st.results[name] = r;
        if (!same && !st.busy && !st.confirm) draw();
      };
      ask();
      refreshTimer = setInterval(ask, Math.max(15000, Number(sc.refresh.every) || 60000));
      onShow = function () { if (!document.hidden) ask(); };
      document.addEventListener("visibilitychange", onShow);
    }
    async function go(id, tapped) {
      stop();
      var sc = screenOf(st.activity, id);
      if (!sc) return;
      st.screen = id;
      st.confirm = null;
      draw();
      if (sc.load) {
        var r = await call(sc.load, {});
        if (st.screen !== id) return;
        // Someone who already answered goes straight to the result.
        if (sc.kind === "choices" && r && sc.then && ((r.voted !== null && r.voted !== undefined) || r.closed)) {
          if (sc.pick) st.results[sc.pick] = r;
          return go(sc.then, false);
        }
        draw();
      }
      if (sc.refresh && sc.refresh.tool) watch(sc);
      if (sc.kind === "steps-timer") follow(sc);
      if (sc.chime && tapped) chime();
    }
    function follow(sc) {
      if (!startedAt) startedAt = Date.now();
      tick = setInterval(function () {
        var span = el.querySelector("[data-act-timer]");
        if (!span) return;
        var s = (Date.now() - startedAt) / 1000;
        st.seconds = s.toFixed(1);
        span.textContent = st.seconds;
        var limit = Number(span.getAttribute("data-limit") || 0);
        if (limit && s > limit) span.className = "over";
      }, 100);
      var ask = async function () {
        var job = (st.results[sc.start] || {}).job;
        var r = await call(sc.status, { job: job });
        if (st.screen !== sc.id) return;
        if (!r) { stop(); draw(); return; }
        if (r.status === "ready") {
          // The card's own time is the one the person experienced.
          var took = (Date.now() - startedAt) / 1000;
          var goal = Number((st.results[sc.start] || {}).limit_seconds || 0);
          st.results._card = { seconds: Math.max(1, Math.round(took)), exact: took.toFixed(1) };
          // The goal was met: the time again, under a name only a build inside its limit has (a screen's badge reads it).
          if (goal && took <= goal) st.results._card.won = took.toFixed(1);
          startedAt = 0;
          return go(sc.then, true);
        }
        if (r.status === "failed") {
          startedAt = 0;
          var why = REASONS[r.reason] || "That did not work: " + r.reason;
          await go(sc.fail || st.activity.start, false);
          st.error = why;
          return draw();
        }
        draw();
        pollTimer = setTimeout(ask, sc.every || 1500);
      };
      ask();
    }
    // Two soft notes, made in the page: no file to load. Browsers allow sound only after a tap.
    function chime() {
      try {
        audio = audio || new (window.AudioContext || window.webkitAudioContext)();
        [660, 880].forEach(function (hz, i) {
          var o = audio.createOscillator();
          var g = audio.createGain();
          o.type = "sine";
          o.frequency.value = hz;
          var t0 = audio.currentTime + i * 0.12;
          g.gain.setValueAtTime(0.0001, t0);
          g.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.35);
          o.connect(g).connect(audio.destination);
          o.start(t0);
          o.stop(t0 + 0.4);
        });
      } catch {
        // No sound here: the screen says everything the sound does.
      }
    }

    el.addEventListener("click", async function (e) {
      var t = e.target.closest ? e.target.closest("[data-act-go],[data-act-call],[data-act-ui],[data-act-seek],[data-href],[data-ask],[data-act-confirm],[data-act-cancel]") : null;
      if (!t || !el.contains(t) || st.busy) return;
      if (t.hasAttribute("data-act-seek")) {
        var media = el.querySelector("[data-act-media]");
        var frame = el.querySelector("[data-act-youtube] iframe");
        var sec = Number(t.getAttribute("data-act-seek")) || 0;
        if (media) { media.currentTime = sec; media.play(); }
        else if (frame) frame.src = frame.src.replace(/[?&]start=\d+/, "").replace(/\?/, "?start=" + sec + "&");
        else { st.ui.play = "1"; draw(); var m = el.querySelector("[data-act-media]"); if (m) m.addEventListener("loadedmetadata", function () { m.currentTime = sec; }, { once: true }); }
        return;
      }
      if (t.hasAttribute("data-act-cancel")) { st.confirm = null; return draw(); }
      if (t.hasAttribute("data-act-confirm") && st.confirm) {
        var c = st.confirm;
        var sent = await call(c.tool, Object.assign({}, c.args, { confirmed: true }));
        st.confirm = null;
        if (sent && c.then) return go(c.then, true);
        return draw();
      }
      if (t.hasAttribute("data-act-ui")) {
        t.getAttribute("data-act-ui").split(";").forEach(function (pair) {
          var i = pair.indexOf(":");
          if (i < 1) return;
          var k = pair.slice(0, i);
          var v = pair.slice(i + 1);
          if (v === "") delete st.ui[k];
          else st.ui[k] = v === "{now}" ? String(Date.now()) : v;
        });
      }
      if (t.hasAttribute("data-href")) { if (opts.open) opts.open(t.getAttribute("data-href")); return; }
      if (t.hasAttribute("data-ask")) { if (opts.ask) opts.ask(t.getAttribute("data-ask")); return; }
      if (t.hasAttribute("data-act-call")) {
        var tool = t.getAttribute("data-act-call");
        var then = t.getAttribute("data-act-then");
        var args = {};
        try { args = JSON.parse(t.getAttribute("data-act-args") || "{}"); } catch { args = {}; }
        if (t.hasAttribute("data-act-form")) {
          var box = t.closest("[data-act-fields]") || el;
          [].forEach.call(box.querySelectorAll("input[name],textarea[name],select[name]"), function (i) {
            args[i.name] = i.type === "checkbox" ? i.checked : i.value.trim();
            st.ui["f_" + i.name] = i.value;
          });
        }
        if (t.hasAttribute("data-act-answers")) {
          args.answers = {};
          Object.keys(st.ui).forEach(function (k) { if (k.indexOf("a_") === 0) args.answers[k.slice(2)] = Number(st.ui[k]); });
        }
        st.busy = true;
        draw();
        var r = await call(tool, args);
        if (!r) return draw();
        if (r.confirm) { st.confirm = { tool: tool, args: args, then: then, summary: r.summary, to: r.to }; return draw(); }
        if (then) return go(then, true);
        return draw();
      }
      if (t.hasAttribute("data-act-go")) return go(t.getAttribute("data-act-go"), true);
      draw();
    });

    go(st.activity.start, false);
    return { state: st, go: go, draw: draw };
  }

  var api = { render: render, mount: mount, h: h, clean: clean, fill: fill, kinds: Object.keys(KINDS) };
  root.BizPlugActivity = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
