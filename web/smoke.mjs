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
    await page.click("#next");
    assert.match(await page.textContent("#problem"), /numeric/);
    await page.fill("#apiId", "12345");
    await page.fill("#apiHash", "a".repeat(32));
    await page.click("#next");
    assert.equal(await page.textContent("#origin"), new URL(page.url()).origin);
    await page.click("#save");
    assert.match(await page.textContent("#problem"), /client ID/);
    await page.click("#back");
    await page.click(".close");
  }
  async function configure(remember) {
    await page.click("#start");
    await page.fill("#apiId", "12345");
    await page.fill("#apiHash", "a".repeat(32));
    await page.click("#next");
    await page.fill("#clientId", "123-test.apps.googleusercontent.com");
    if (remember) await page.check("#remember");
    await page.click("#save");
    await page.waitForFunction(
      () => document.querySelector("#settings").textContent === "Settings",
    );
  }
  await configure(false);
  await page.route("https://accounts.google.com/gsi/client", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `
    window.google={accounts:{oauth2:{
      initTokenClient(opts){return {requestAccessToken(){
       if(opts.scope!=="https://www.googleapis.com/auth/drive.file"||opts.include_granted_scopes!==false)throw Error("Unexpected scope")
       opts.callback({access_token:"fixture",expires_in:3600})
      }}},
      revoke:(token,done)=>done({success:true}),hasGrantedAllScopes:()=>location.hostname==="driveup.test"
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
  await configure(true);
  await page.waitForFunction(async () => {
    const db = await new Promise((resolve) => {
      const r = indexedDB.open("driveup-account-v1");
      r.onsuccess = () => resolve(r.result);
    });
    const data = await new Promise((resolve) => {
      const r = db.transaction("account").objectStore("account").get("profile");
      r.onsuccess = () => resolve(r.result);
    });
    db.close();
    return (
      data?.key?.extractable === false &&
      data.ciphertext instanceof ArrayBuffer &&
      !JSON.stringify(data).includes("123-test")
    );
  });
  await page.reload();
  await page.waitForFunction(
    () => document.querySelector("#settings").textContent === "Settings",
  );
  await page.click("#google");
  await page.click("#approve");
  await page.waitForFunction(
    () => document.querySelector("#google").textContent === "Reconnect",
  );
  await page.reload();
  await page.waitForFunction(
    () => document.querySelector("#google").textContent === "Reconnect",
  );
  await page.fill("#channel", "https://t.me/example");
  await page.fill("#folder", "https://drive.google.com/drive/folders/test");
  page.once("dialog", (d) => d.accept());
  await Promise.all([page.waitForEvent("load"), page.click("#clear")]);
  await page.waitForFunction(
    () =>
      document.querySelector("#settings").textContent === "Setup" &&
      !document.querySelector("#start").disabled,
  );
  await configure(false);
  await page.reload();
  await page.waitForFunction(
    () =>
      document.querySelector("#settings").textContent === "Setup" &&
      !document.querySelector("#start").disabled,
  );
  assert.deepEqual(errors, []);
  console.log("Chrome desktop and mobile layout checks passed");
} finally {
  await browser?.close();
  server.close();
}
