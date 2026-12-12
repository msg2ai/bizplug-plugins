// SPDX-License-Identifier: MIT
// 80's Computer, a BizPlug card layout. Copyright (c) 2026 msg2ai and the BizPlug contributors.
// Licensed under the MIT License: see LICENSE in https://github.com/msg2ai/bizplug-plugins.
//
// The menu as a 1980s green-screen computer: a CRT with scanlines, a rolling scan bar and a slow flicker (CSS only),
// a boot line that types itself, a glowing plug in a round bubble, and the options as a numbered terminal menu with
// a blinking cursor. All motion is CSS (@keyframes lay-eighties-computer-*) and stops under prefers-reduced-motion.
function render(ctx) {
  const h = ctx.h;
  const b = ctx.business;
  const opts = ctx.options;
  if (!opts.length) return "";

  // The plug, drawn in the bubble: two prongs, the body and the cord (24 by 24, filled in the phosphor colour).
  const plug =
    '<svg class="lay-eighties-computer-plug" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 2h2v5H9zM13 2h2v5h-2zM6 7h12v4a6 6 0 0 1-5 5.9V19a3 3 0 0 1-3 3H8v-2h2a1 1 0 0 0 1-1v-2.1A6 6 0 0 1 6 11z"/></svg>';
  const logo = b.logo
    ? '<span class="lay-eighties-computer-logo"><img src="' + h(b.logo) + '" alt=""></span>'
    : "";

  const name = String(b.name || "").toUpperCase();
  const head =
    '<div class="lay-eighties-computer-head">' +
    '<span class="lay-eighties-computer-bubble">' + plug + "</span>" +
    '<div class="lay-eighties-computer-id">' +
    '<span class="lay-eighties-computer-boot">BIZPLUG OS 1.0 &middot; 640K OK &middot; READY</span>' +
    "<b>" + h(name) + "</b>" +
    (b.subtitle ? "<small>" + h(b.subtitle) + "</small>" : "") +
    "</div>" + logo + "</div>" +
    (b.banner ? '<img class="lay-eighties-computer-bn" src="' + h(b.banner) + '" alt="">' : "");

  const rows = opts
    .map(function (o, i) {
      return (
        '<button class="lay-eighties-computer-row' + (o.start ? " lay-eighties-computer-start" : "") + '" data-open="' + o.index + '">' +
        '<span class="lay-eighties-computer-key">[' + (i + 1) + "]</span>" +
        '<span class="lay-eighties-computer-ic">' + o.icon + "</span>" +
        '<span class="lay-eighties-computer-tx"><b>' + h(o.title) + (o.start ? " <em>&lt;START HERE&gt;</em>" : "") + "</b><small>" + h(o.description) + "</small></span>" +
        "</button>"
      );
    })
    .join("");

  return (
    '<div class="lay-eighties-computer-crt">' +
    '<div class="lay-eighties-computer-screen">' + head +
    '<div class="lay-eighties-computer-title">MAIN MENU</div>' +
    '<div class="lay-eighties-computer-menu">' + rows + "</div>" +
    '<div class="lay-eighties-computer-prompt">&gt; SELECT AN OPTION<span class="lay-eighties-computer-cursor"></span></div>' +
    "</div>" +
    '<span class="lay-eighties-computer-scan" aria-hidden="true"></span>' +
    "</div>"
  );
}
