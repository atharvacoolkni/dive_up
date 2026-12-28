import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import assert from "node:assert/strict";
const server = createServer(async (req, res) => {
  const name = req.url === "/" ? "index.html" : req.url.slice(1);
  if (!/^(index\.html|app\.[\da-f]+\.js)$/.test(name)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader(
    "Content-Type",
    name.endsWith(".js") ? "text/javascript" : "text/html;charset=utf-8",
  );
  res.end(await readFile("dist/" + name));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL || "chrome",
    headless: true,
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  await page.goto("http://127.0.0.1:" + server.address().port);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    if (process.env.SCREEN)
      await page.screenshot({
        path: process.env.SCREEN + width + ".png",
        fullPage: true,
      });
    assert.equal(
      await page.evaluate(() => document.body.scrollWidth <= innerWidth),
      true,
    );
    assert.equal(await page.locator("#filters input:checked").count(), 6);
    await page.click("#settings");
    await page.locator("#apiId").waitFor();
    await page.click(".close");
    await page.click("#start");
    assert.match(await page.textContent("#status"), /Paste a channel/);
  }
  assert.deepEqual(errors, []);
  console.log("Chrome desktop and mobile layout checks passed");
} finally {
  await browser?.close();
  server.close();
}
