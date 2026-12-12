// Comet Watch: an observatory on a hill keeps the town below safe from a field of space rocks drifting down. Slide the
// telescope, fire light beams, and break up every rock before the field reaches the hill. Rocks throw embers back; a
// falling star gives two beams at once for a while. BizPlug's own game for the activities kit (plug-in 0.127.0).
function game(ctx) {
  var W = 240;
  var H = 300;
  var GROUND = 272;
  var light = ctx && ctx.mode === "light";
  var SKY = light ? "#dfe8f5" : "#0b1022";
  var STAR = light ? "#9fb0cc" : "#c9d6ff";
  var HILL = light ? "#7fa36a" : "#22402e";
  var TOWN = light ? "#56627a" : "#3a4566";
  var KINDS = [
    { fill: "#a9c7e8", edge: "#6e8fb3", pts: 30 }, // ice
    { fill: "#b08a6e", edge: "#7a5c46", pts: 20 }, // stone
    { fill: "#e0864f", edge: "#a85a2c", pts: 10 }, // ember rock
  ];
  // Each rock's outline: 7 points around its centre, from the rock's own seed so it keeps its shape.
  function outline(seed) {
    var pts = [];
    var a = seed;
    for (var i = 0; i < 7; i++) {
      a = (a * 9301 + 49297) % 233280;
      var r = 0.75 + (a / 233280) * 0.35;
      var ang = (i / 7) * Math.PI * 2;
      pts.push(Math.cos(ang) * r, Math.sin(ang) * r);
    }
    return pts;
  }
  function wave(s, rand) {
    s.rocks = [];
    var rows = Math.min(5, 3 + Math.floor((s.wave - 1) / 2));
    for (var r = 0; r < rows; r++)
      for (var c = 0; c < 7; c++)
        s.rocks.push({ c: c, r: r, kind: r === 0 ? 0 : r < 3 ? 1 : 2, shape: outline(Math.floor(rand() * 10000)), spin: rand() * 6 });
    s.fx = 24;
    s.fy = 34;
    s.vx = 0.25 + s.wave * 0.05;
    s.drop = 0;
    s.ready = 70;
  }
  function start(rand) {
    var s = { score: 0, over: false, lives: 3, wave: 1, x: W / 2, beams: [], embers: [], bits: [], stars: [], power: 0, cool: 0, hurt: 0, t: 0, sky: [] };
    for (var i = 0; i < 28; i++) s.sky.push([Math.floor(rand() * W), Math.floor(rand() * (GROUND - 40)), rand() < 0.2 ? 1.2 : 0.7]);
    wave(s, rand);
    s.status = status(s);
    return s;
  }
  function status(s) {
    return "Wave " + s.wave + " · " + (s.lives > 0 ? new Array(s.lives + 1).join("♥") : "");
  }
  function pos(s, k) {
    return { x: s.fx + k.c * 28, y: s.fy + k.r * 24 };
  }
  function step(s, input, rand) {
    s.t++;
    if (s.hurt > 0) s.hurt--;
    if (s.power > 0) s.power--;
    if (s.cool > 0) s.cool--;
    s.bits = s.bits.filter(function (b) {
      b.x += b.vx;
      b.y += b.vy;
      b.vy += 0.05;
      b.t--;
      return b.t > 0;
    });
    if (s.ready > 0) {
      s.ready--;
      s.status = status(s);
      return s;
    }
    // The telescope.
    if (input.left) s.x = Math.max(14, s.x - 2.2);
    if (input.right) s.x = Math.min(W - 14, s.x + 2.2);
    if ((input.a || input.up) && s.cool === 0 && s.beams.length < (s.power ? 4 : 2)) {
      if (s.power) s.beams.push({ x: s.x - 5, y: GROUND - 22 }, { x: s.x + 5, y: GROUND - 22 });
      else s.beams.push({ x: s.x, y: GROUND - 22 });
      s.cool = 14;
    }
    s.beams = s.beams.filter(function (b) {
      b.y -= 5;
      return b.y > -10;
    });
    // The field drifts side to side and comes lower at each wall.
    var alive = s.rocks;
    var minC = 9, maxC = -1, maxR = 0;
    alive.forEach(function (k) {
      minC = Math.min(minC, k.c);
      maxC = Math.max(maxC, k.c);
      maxR = Math.max(maxR, k.r);
    });
    var speed = s.vx * (1 + (35 - alive.length) / 25);
    s.fx += speed;
    var left = s.fx + minC * 28;
    var right = s.fx + maxC * 28;
    if (right > W - 16 || left < 16) {
      s.vx = -s.vx;
      s.fx += s.vx * 2;
      s.fy += 8;
    }
    // Beams against rocks.
    for (var i = s.beams.length - 1; i >= 0; i--) {
      var b = s.beams[i];
      for (var j = 0; j < alive.length; j++) {
        var p = pos(s, alive[j]);
        if (Math.abs(b.x - p.x) < 10 && Math.abs(b.y - p.y) < 10) {
          var k = alive[j];
          s.score += KINDS[k.kind].pts;
          for (var n = 0; n < 6; n++) s.bits.push({ x: p.x, y: p.y, vx: (rand() - 0.5) * 2.4, vy: (rand() - 0.8) * 2, t: 24, c: KINDS[k.kind].edge });
          alive.splice(j, 1);
          s.beams.splice(i, 1);
          if (rand() < 0.06) s.stars.push({ x: p.x, y: p.y });
          break;
        }
      }
    }
    // Embers from the lowest rock of a random column.
    if (alive.length && rand() < 0.005 + s.wave * 0.003) {
      var col = alive[Math.floor(rand() * alive.length)].c;
      var low = null;
      alive.forEach(function (k) {
        if (k.c === col && (!low || k.r > low.r)) low = k;
      });
      var lp = pos(s, low);
      s.embers.push({ x: lp.x, y: lp.y + 8 });
    }
    var hitMe = false;
    s.embers = s.embers.filter(function (e) {
      e.y += 1.8 + s.wave * 0.1;
      if (s.hurt === 0 && e.y > GROUND - 22 && e.y < GROUND - 4 && Math.abs(e.x - s.x) < 11) {
        hitMe = true;
        return false;
      }
      return e.y < GROUND;
    });
    s.stars = s.stars.filter(function (st) {
      st.y += 1.2;
      if (st.y > GROUND - 24 && st.y < GROUND && Math.abs(st.x - s.x) < 12) {
        s.power = 480;
        s.score += 50;
        return false;
      }
      return st.y < GROUND;
    });
    if (hitMe) {
      s.lives--;
      s.hurt = 90;
      s.embers = [];
      for (var m = 0; m < 10; m++) s.bits.push({ x: s.x, y: GROUND - 14, vx: (rand() - 0.5) * 3, vy: -rand() * 2.5, t: 30, c: "#ffd27a" });
      if (s.lives <= 0) s.over = true;
    }
    // The field reached the hill.
    if (alive.length && s.fy + maxR * 24 + 10 >= GROUND - 26) {
      s.lives = 0;
      s.over = true;
    }
    if (!alive.length && !s.over) {
      s.wave++;
      s.score += 100 * s.wave;
      s.beams = [];
      s.embers = [];
      wave(s, rand);
    }
    s.status = status(s);
    return s;
  }
  function draw(s) {
    var out = [["rect", 0, 0, W, H, SKY]];
    s.sky.forEach(function (st, i) {
      var tw = (s.t + i * 13) % 90 < 6 ? 0.4 : 1;
      out.push(["circle", st[0], st[1], st[2] * tw, STAR]);
    });
    s.rocks.forEach(function (k) {
      var p = pos(s, k);
      var kind = KINDS[k.kind];
      var size = 9;
      var rot = k.spin + s.t * 0.01;
      var pts = ["poly", kind.edge];
      var inner = ["poly", kind.fill];
      for (var i = 0; i < k.shape.length; i += 2) {
        var x = k.shape[i];
        var y = k.shape[i + 1];
        var rx = x * Math.cos(rot) - y * Math.sin(rot);
        var ry = x * Math.sin(rot) + y * Math.cos(rot);
        pts.push(p.x + rx * size, p.y + ry * size);
        inner.push(p.x + rx * (size - 2), p.y + ry * (size - 2));
      }
      if (k.kind === 2) out.push(["poly", "#e0864f44", p.x - 4, p.y - 6, p.x + 4, p.y - 6, p.x, p.y - 20]);
      out.push(pts, inner);
      out.push(["circle", p.x - 2, p.y - 2, 1.6, kind.edge]);
    });
    s.beams.forEach(function (b) {
      out.push(["line", b.x, b.y, b.x, b.y + 10, "#fff6b0", 2.4]);
    });
    s.embers.forEach(function (e) {
      out.push(["circle", e.x, e.y, 2.6, "#ff9a4a"]);
      out.push(["line", e.x, e.y - 3, e.x, e.y - 9, "#ff9a4a66", 2]);
    });
    s.stars.forEach(function (st) {
      out.push(["poly", "#ffe066", st.x, st.y - 6, st.x + 2, st.y - 2, st.x + 6, st.y, st.x + 2, st.y + 2, st.x, st.y + 6, st.x - 2, st.y + 2, st.x - 6, st.y, st.x - 2, st.y - 2]);
    });
    s.bits.forEach(function (b) {
      out.push(["rect", b.x - 1, b.y - 1, 2, 2, b.c]);
    });
    // The hill, the town lights, and the observatory with its telescope.
    out.push(["poly", HILL, 0, GROUND, 60, GROUND - 6, 120, GROUND - 2, 180, GROUND - 7, W, GROUND, W, H, 0, H]);
    for (var t = 0; t < 9; t++) {
      var tx = 10 + t * 27;
      var th = 8 + ((t * 7) % 5) * 2;
      out.push(["rect", tx, H - th - 4, 14, th, TOWN, 1]);
      out.push(["rect", tx + 4, H - th + 1, 3, 3, "#ffd27a"]);
    }
    if (!(s.hurt > 0 && s.t % 10 < 5)) {
      out.push(["rect", s.x - 12, GROUND - 10, 24, 10, light ? "#e8e8ee" : "#cfd6e6", 2]);
      out.push(["circle", s.x, GROUND - 10, 9, light ? "#f4f4f8" : "#e4e9f5"]);
      out.push(["line", s.x, GROUND - 14, s.x, GROUND - 24, s.power ? "#ffe066" : "#8a96b0", 4]);
    }
    if (s.ready > 0) out.push(["text", W / 2, 150, "Wave " + s.wave, "#ffe066", 14]);
    return out;
  }
  return {
    width: W,
    height: H,
    controls: ["left", "right", "a"],
    action: "Fire",
    help: "Left and right move the telescope, space or Fire sends a beam. Catch a falling star for two beams at once.",
    start: start,
    step: step,
    draw: draw,
  };
}
