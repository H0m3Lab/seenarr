// App logo (0.2.8): the files exist, carry no active content, and every page links them.
// Static files are served without a login (the sign-in hook only guards /api/), so the sign-in page shows the logo too.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Read from the built site (web/dist), which is what the app serves.
const web = new URL('../../../web/dist/', import.meta.url);

test('logo.svg is plain artwork: no script, links or event handlers', () => {
  const svg = readFileSync(new URL('logo.svg', web), 'utf8');
  assert.match(svg, /^<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.doesNotMatch(svg, /<script|foreignObject|href=|@import|\son[a-z]+=/i);
});

test('the page links the tab icon and the home-screen icon', () => {
  const html = readFileSync(new URL('index.html', web), 'utf8');
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/logo\.svg"/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"/);
  const png = readFileSync(new URL('apple-touch-icon.png', web));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180, 180]);
});
