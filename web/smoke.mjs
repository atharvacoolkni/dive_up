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
    assert.equal(await page.isDisabled("#start"), true);
    assert.match(await page.textContent("#status"), /Local setup/);
  }
  await page.click("#settings");
  await page.fill("#clientId", "123-test.apps.googleusercontent.com");
  await page.click("#save");
  await page.route("https://accounts.google.com/gsi/client", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `
    window.google={accounts:{oauth2:{
      initTokenClient(opts){return {requestAccessToken(){
       if(opts.scope!=="https://www.googleapis.com/auth/drive.file"||opts.include_granted_scopes!==false)throw Error("Unexpected scope")
       opts.callback({access_token:"fixture",expires_in:3600})
      }}},
      hasGrantedAllScopes:()=>false
    }}}
  `,
    }),
  );
  await page.click("#google");
  await page.click("#approve");
  assert.match(await page.textContent("#status"), /permission was not granted/);
  await page.route("https://driveup.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({
      path: "dist" + (path === "/" ? "/index.html" : path),
    });
  });
  await page.goto("https://driveup.test/");
  assert.equal(await page.isVisible("#settings"), false);
  assert.equal(await page.locator("#config").count(), 0);
  assert.equal(await page.isDisabled("#tg"), true);
  assert.equal(await page.isDisabled("#google"), true);
  assert.match(await page.textContent("#status"), /Preview only/);
  assert.deepEqual(errors, []);
  console.log("Chrome desktop and mobile layout checks passed");
} finally {
  await browser?.close();
  server.close();
}
