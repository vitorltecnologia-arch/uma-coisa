// Gera os PNGs a partir de SVG usando o Chromium do Playwright.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const out = path.join(__dirname, '..', 'public', 'icons');
const full = (pad) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" ${pad ? '' : 'rx="112"'} fill="#2f6f5e"/><g transform="translate(256 256) scale(${pad ? 0.78 : 1}) translate(-256 -256)"><circle cx="256" cy="256" r="150" fill="none" stroke="#dcebe5" stroke-width="22" opacity=".45"/><circle cx="256" cy="256" r="62" fill="#f6f3ee"/></g></svg>`;
// badge: monocromático (Android usa só o canal alfa)
const badge = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><circle cx="48" cy="48" r="34" fill="none" stroke="#fff" stroke-width="7"/><circle cx="48" cy="48" r="14" fill="#fff"/></svg>`;
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage();
  const shot = async (svg, size, file, transparent) => {
    await p.setViewportSize({ width: size, height: size });
    await p.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
    await p.screenshot({ path: path.join(out, file), omitBackground: transparent });
  };
  await shot(full(false), 192, 'icon-192.png', true);
  await shot(full(false), 512, 'icon-512.png', true);
  await shot(full(true), 512, 'icon-maskable-512.png', false);
  await shot(full(true), 180, 'apple-touch-icon.png', false);
  await shot(badge, 96, 'badge-96.png', true);
  await b.close();
})();
