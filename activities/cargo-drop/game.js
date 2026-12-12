// Cargo Drop: crates are lowered into a ship's hold. Slide and turn each load so it lands snugly; a row filled from
// wall to wall is unloaded and the crates above settle. Loads come as a pair, a row of three, a corner, a square or a
// cross. The hold is 9 crates wide and 15 deep. BizPlug's own game for the activities kit (plug-in 0.127.0).
function game(ctx) {
  var C = 16; // one crate, in the game's units
  var COLS = 9;
  var ROWS = 15;
  var SIDE = 64; // the panel on the right: the next load and the rows unloaded
  var LOADS = [
    { cells: [[0, 0], [1, 0]], mark: "#3b8ea5", weight: 3 },
    { cells: [[0, 0], [1, 0], [2, 0]], mark: "#c94f3d", weight: 3 },
    { cells: [[0, 0], [0, 1], [1, 1]], mark: "#2f7d4a", weight: 3 },
    { cells: [[0, 0], [1, 0], [0, 1], [1, 1]], mark: "#d9a03a", weight: 2 },
    { cells: [[1, 0], [0, 1], [1, 1], [2, 1], [1, 2]], mark: "#5a4fb0", weight: 1 },
  ];
  var TOTAL = LOADS.reduce(function (n, l) { return n + l.weight; }, 0);
  var light = ctx && ctx.mode === "light";
  var HOLD = light ? "#e7e1d6" : "#1c1915";
  var PLANK = light ? "#d8cfc0" : "#26221c";
  var PANEL = light ? "#efe9df" : "#15130f";
  var INK = light ? "#3a3128" : "#e8dcc8";
  var WOOD = "#b98a52";
  var EDGE = "#7a5631";

  function pick(rand) {
    var r = rand() * TOTAL;
    for (var i = 0; i < LOADS.length; i++) {
      r -= LOADS[i].weight;
      if (r < 0) return i;
    }
    return 0;
  }
  // The cells of a load turned `turn` quarter turns, moved so its top-left cell is at 0,0.
  function shape(kind, turn) {
    var cells = LOADS[kind].cells.map(function (c) { return [c[0], c[1]]; });
    for (var t = 0; t < (turn % 4); t++) cells = cells.map(function (c) { return [-c[1], c[0]]; });
    var mx = Math.min.apply(null, cells.map(function (c) { return c[0]; }));
    var my = Math.min.apply(null, cells.map(function (c) { return c[1]; }));
    return cells.map(function (c) { return [c[0] - mx, c[1] - my]; });
  }
  function fits(s, kind, turn, x, y) {
    var cells = shape(kind, turn);
    for (var i = 0; i < cells.length; i++) {
      var cx = x + cells[i][0];
      var cy = y + cells[i][1];
      if (cx < 0 || cx >= COLS || cy >= ROWS) return false;
      if (cy >= 0 && s.hold[cy][cx] >= 0) return false;
    }
    return true;
  }
  function spawn(s, rand) {
    s.kind = s.next;
    s.next = pick(rand);
    s.turn = 0;
    var w = Math.max.apply(null, shape(s.kind, 0).map(function (c) { return c[0]; })) + 1;
    s.x = Math.floor((COLS - w) / 2);
    s.y = 0;
    s.fall = 0;
    if (!fits(s, s.kind, s.turn, s.x, s.y)) s.over = true;
  }
  function start(rand) {
    var s = { score: 0, over: false, rows: 0, level: 1, hold: [], fall: 0, slide: 0, flash: [], flashT: 0 };
    for (var y = 0; y < ROWS; y++) {
      var row = [];
      for (var x = 0; x < COLS; x++) row.push(-1);
      s.hold.push(row);
    }
    s.next = pick(rand);
    spawn(s, rand);
    s.status = status(s);
    return s;
  }
  function status(s) {
    return "Level " + s.level + " · " + s.rows + " rows";
  }
  function pace(s) {
    return Math.max(6, 42 - (s.level - 1) * 4);
  }
  function land(s, rand) {
    var cells = shape(s.kind, s.turn);
    for (var i = 0; i < cells.length; i++) {
      var cy = s.y + cells[i][1];
      if (cy < 0) {
        s.over = true;
        return;
      }
      s.hold[cy][s.x + cells[i][0]] = s.kind;
    }
    var full = [];
    for (var y = 0; y < ROWS; y++) if (s.hold[y].every(function (v) { return v >= 0; })) full.push(y);
    if (full.length) {
      s.flash = full;
      s.flashT = 12;
      s.score += [0, 10, 30, 60, 100, 150][full.length] * s.level;
      s.rows += full.length;
      s.level = 1 + Math.floor(s.rows / 8);
    } else spawn(s, rand);
  }
  function step(s, input, rand) {
    if (s.flashT > 0) {
      s.flashT--;
      if (s.flashT === 0) {
        s.hold = s.hold.filter(function (row, y) { return s.flash.indexOf(y) < 0; });
        while (s.hold.length < ROWS) {
          var row = [];
          for (var x = 0; x < COLS; x++) row.push(-1);
          s.hold.unshift(row);
        }
        s.flash = [];
        spawn(s, rand);
      }
      s.status = status(s);
      return s;
    }
    var hit = input.hit || {};
    // Turn: up or the action button. A load next to a wall is nudged away from it when it turns.
    if (hit.up || hit.a) {
      var t = (s.turn + 1) % 4;
      var kicks = [0, -1, 1, -2, 2];
      for (var k = 0; k < kicks.length; k++)
        if (fits(s, s.kind, t, s.x + kicks[k], s.y)) {
          s.turn = t;
          s.x += kicks[k];
          break;
        }
    }
    // Slide: once on a press, then again every 5 steps while it is held.
    var dir = input.left && !input.right ? -1 : input.right && !input.left ? 1 : 0;
    if (dir === 0) s.slide = 0;
    else {
      if (hit.left || hit.right || s.slide === 0 || (s.slide > 10 && s.slide % 5 === 0)) if (fits(s, s.kind, s.turn, s.x + dir, s.y)) s.x += dir;
      s.slide++;
    }
    s.fall += input.down ? 8 : 1;
    if (s.fall >= pace(s)) {
      s.fall = 0;
      if (fits(s, s.kind, s.turn, s.x, s.y + 1)) {
        s.y++;
        if (input.down) s.score += 1;
      } else land(s, rand);
    }
    s.status = status(s);
    return s;
  }
  function crate(out, x, y, size, mark) {
    out.push(["rect", x + 0.5, y + 0.5, size - 1, size - 1, EDGE, 2]);
    out.push(["rect", x + 2, y + 2, size - 4, size - 4, WOOD, 1]);
    out.push(["line", x + 3, y + 3, x + size - 3, y + size - 3, EDGE, 1]);
    out.push(["line", x + size - 3, y + 3, x + 3, y + size - 3, EDGE, 1]);
    out.push(["rect", x + size / 2 - size / 6, y + size / 2 - size / 6, size / 3, size / 3, mark, 1]);
  }
  function draw(s) {
    var out = [["rect", 0, 0, COLS * C + SIDE, ROWS * C, PANEL], ["rect", 0, 0, COLS * C, ROWS * C, HOLD]];
    for (var p = 1; p < ROWS; p += 2) out.push(["rect", 0, p * C, COLS * C, C, PLANK]);
    for (var y = 0; y < ROWS; y++)
      for (var x = 0; x < COLS; x++) {
        var v = s.hold[y][x];
        if (v < 0) continue;
        if (s.flash.indexOf(y) >= 0 && s.flashT % 4 < 2) out.push(["rect", x * C, y * C, C, C, "#fff6d8"]);
        else crate(out, x * C, y * C, C, LOADS[v].mark);
      }
    if (!s.flash.length && !s.over) {
      // Where the load would land: its outline on the floor of the hold.
      var gy = s.y;
      while (fits(s, s.kind, s.turn, s.x, gy + 1)) gy++;
      shape(s.kind, s.turn).forEach(function (c) {
        out.push(["rect", (s.x + c[0]) * C + 3, (gy + c[1]) * C + 3, C - 6, C - 6, light ? "#00000014" : "#ffffff14", 2]);
      });
      shape(s.kind, s.turn).forEach(function (c) {
        if (s.y + c[1] >= 0) crate(out, (s.x + c[0]) * C, (s.y + c[1]) * C, C, LOADS[s.kind].mark);
      });
      // The crane's line down to the load.
      out.push(["line", (s.x + 0.5) * C, 0, (s.x + 0.5) * C, Math.max(0, s.y * C), "#8a8a8a", 1]);
    }
    var px = COLS * C + 8;
    out.push(["text", px, 14, "NEXT", INK, 8, "left"]);
    shape(s.next, 0).forEach(function (c) { crate(out, px + c[0] * 12, 24 + c[1] * 12, 12, LOADS[s.next].mark); });
    out.push(["text", px, 88, "ROWS", INK, 8, "left"]);
    out.push(["text", px, 102, String(s.rows), INK, 14, "left"]);
    out.push(["text", px, 128, "LEVEL", INK, 8, "left"]);
    out.push(["text", px, 142, String(s.level), INK, 14, "left"]);
    return out;
  }
  return {
    width: COLS * C + SIDE,
    height: ROWS * C,
    controls: ["left", "down", "right", "a"],
    action: "Turn",
    help: "Left and right slide the load, up or Turn turns it, down lowers it faster. Fill a row from wall to wall to unload it.",
    start: start,
    step: step,
    draw: draw,
  };
}
