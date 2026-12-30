// Drives the real ui.html in headless Chromium against a mock bridge and
// screenshots each screen at 475x560. No request leaves the machine: every
// URL is answered (or refused) by Playwright's router.
//
//   node tools/ui-drive.mjs <screenshot-dir>
//
// Needs Playwright, taken from ../sorb-e2e (or set PLAYWRIGHT_DIR).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { injectDemoKey } from "../scripts/demo-key.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(process.env.PLAYWRIGHT_DIR || join(ROOT, "../sorb-e2e/package.json"));
const { chromium } = require("playwright");

const OUT = process.argv[2] || join(ROOT, "dist/shots");
mkdirSync(OUT, { recursive: true });
const SOURCE = readFileSync(join(ROOT, "ui.html"), "utf8");
const KEYED = injectDemoKey(SOURCE, "sorb_pk_testdemo");
const HOST = "http://plugin.test";
const NAME = "Zelda Realname";
const SECRET = "secret-client-colour";

const SAVED_VALUES = ["#f26722"];
const hostPage = (restore, noVariables) => `<!doctype html><body style="margin:0">
<iframe id="ui" sandbox="allow-scripts" src="/ui.html" style="width:475px;height:560px;border:0"></iframe>
<script>
  window.outbound = [];
  const frame = document.getElementById('ui');
  const send = (type, extra) => frame.contentWindow.postMessage({ pluginMessage: Object.assign({ type }, extra) }, '*');
  window.sendToPlugin = send;
  addEventListener('message', (e) => { if (e.data && e.data.pluginMessage) window.outbound.push(e.data.pluginMessage); });
  frame.addEventListener('load', () => {
    send('sorb-restore', { data: ${JSON.stringify(restore)} });
    send('figmaUser', { name: ${JSON.stringify(NAME)} });
    send('tokens', { tokens: ${JSON.stringify(noVariables ? {} : { [SECRET]: "#abcdef" })}, darkTokens: {}, hasDark: false, source: 'open' });
  });
</script>`;

const browser = await chromium.launch();
const summary = {};
const tabReport = {};

// Tab through the current screen: what gets focus, in order, and whether the
// focus can be seen (an outline, or a changed shadow, border or background).
async function tabThrough(s, name, ui = s.ui) {
  await ui.evaluate(() => {
    document.activeElement?.blur();
    if (!document.getElementById("noAnim")) {
      const st = document.createElement("style"); st.id = "noAnim"; st.textContent = "*{transition:none!important}";
      document.head.appendChild(st);
    }
    window.__look = (e) => { const c = getComputedStyle(e); return [c.boxShadow, c.borderColor, c.backgroundColor, c.textDecorationLine].join("|"); };
    window.__rest = new Map([...document.querySelectorAll("*")].map((e) => [e, window.__look(e)]));
    window.__seen = new Set();
    // start from the top of the document
    const top = document.createElement("span"); top.tabIndex = -1; document.body.prepend(top); top.focus(); top.remove();
  });
  const order = [];
  for (let i = 0; i < 70; i++) {
    await s.page.keyboard.press("Tab");
    const step = await ui.evaluate(() => {
      const e = document.activeElement;
      if (!e || e === document.body) return null;
      if (window.__seen.has(e)) return "again";
      window.__seen.add(e);
      const c = getComputedStyle(e);
      const outline = c.outlineStyle !== "none" && parseFloat(c.outlineWidth) > 0;
      const r = e.getBoundingClientRect();
      const label = (e.getAttribute("aria-label") || e.labels?.[0]?.textContent || e.querySelector?.(".ct")?.textContent || e.textContent || e.placeholder || e.id || "").trim().replace(/\s+/g, " ").slice(0, 40);
      // a wrapper may draw the ring (:focus-within)
      const changed = [e, e.parentElement].some((n) => window.__rest.get(n) !== window.__look(n));
      const seen = outline || changed;
      return `${label || e.tagName.toLowerCase()}${seen ? "" : "  [NO VISIBLE FOCUS]"}${r.width && r.height ? "" : "  [NOT ON SCREEN]"}`;
    });
    if (step === "again") break;
    if (step) order.push(step);
  }
  tabReport[name] = order;
  assert.deepEqual(order.filter((x) => x.includes("[")), [], `${name}: focus not visible or off screen`);
}

async function scenario(name, { html = KEYED, restore = {}, noVariables = false, savedTokens, latestDown } = {}) {
  const context = await browser.newContext({ viewport: { width: 475, height: 560 }, deviceScaleFactor: 2 });
  const log = [];
  const errors = [];
  const bridge = { mode: "ok", next: 0, poll: { status: "pending" }, version: 0, noFeatures: false, tokens: savedTokens, db: latestDown ? false : true };
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === HOST) {
      return route.fulfill({ contentType: "text/html", body: url.pathname === "/ui.html" ? html : hostPage(restore, noVariables) });
    }
    const method = req.method();
    // The plugin frame's origin is "null", as in Figma. The bridge allows it and
    // exposes no response headers; the cloud's plugin routes allow any origin.
    const hosted = url.hostname === "bridge.sorbcloud.com";
    const own = /^(localhost|127\.0\.0\.1)$/.test(url.hostname);
    const cors = {
      "access-control-allow-origin": hosted || own ? "null" : "*",
      "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-allow-methods": "GET, HEAD, PUT, POST, DELETE",
    };
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    log.push({ method, url: req.url(), auth: req.headers().authorization || "", body: req.postData() || "" });
    if (bridge.mode === "offline") return route.abort("internetdisconnected");
    const reply = (status, body, headers = {}) =>
      route.fulfill({ status, headers: { ...cors, ...headers }, contentType: "application/json", body: JSON.stringify(body) });
    if (bridge.mode === "busy") return reply(429, { code: "rate_limited", retryAfterMs: 20000 }, { "Retry-After": "20" });
    if (own && bridge.noLocal) return route.abort("connectionrefused");
    const path = url.pathname;

    // ── the cloud ──
    if (path.startsWith("/api/")) {
      if (bridge.db === false) return reply(500, { error: "publish_failed" });
      if (path === "/api/plugin-connect/start") return reply(200, { ok: true });
      if (path === "/api/plugin-connect/poll") return reply(200, bridge.poll);
      if (path === "/api/plugin/publish-tokens") {
        if (bridge.publish) return reply(bridge.publish.ok ? 200 : 403, bridge.publish);
        const sent = JSON.parse(req.postData()).tokens;
        if (Object.values(sent).some((v) => String(v).length > 4096)) {
          return reply(413, { error: "payload_too_large", message: "A token value is longer than 4,096 characters." });
        }
        bridge.tokens = sent;
        return reply(200, { ok: true, count: Object.keys(sent).length, version: ++bridge.version, tokenSetName: "Figma Variables" });
      }
      if (path === "/api/orgs/resolve") return reply(200, { bridgeMode: "A", bridgeUrl: "https://bridge.sorbcloud.com", orgId: "o1", ...bridge.resolve });
      return reply(404, { error: "Not found" });
    }

    // ── both bridges ──
    // /health stays 200 when the database is down. A hosted bridge says what it can't serve.
    if (path === "/health") {
      return reply(200, {
        ok: true, namespace: "acme", activePreviews: 0, verifications: 0,
        ...(own || bridge.noFeatures ? {} : { features: { resolved: false, artifacts: false, graft: false, usages: false, verify: false } }),
      });
    }
    if (path === "/verify/activity") return reply(200, method === "GET" ? { latest: null } : { ok: true });
    if (path === "/preview" && method === "POST") {
      if (bridge.createDelay) await new Promise((r) => setTimeout(r, bridge.createDelay));
      return reply(200, { id: `visitor${++bridge.next}` });
    }
    if (path.startsWith("/preview/")) {
      if (method === "DELETE" && bridge.deleteHangs) return;
      if (bridge.mode === "expired" && method === "PUT") { bridge.mode = "ok"; return reply(404, { error: "Preview not found" }); }
      return reply(200, { ok: true });
    }
    // The saved tokens, {} when there are none, 503 when the database is down.
    if (path === "/tokens/latest") {
      if (bridge.latestDelay) await new Promise((r) => setTimeout(r, bridge.latestDelay));
      return bridge.db === false || bridge.latestBroken ? reply(503, { error: "Service unavailable", code: "db_unavailable" }) : reply(200, bridge.tokens || {});
    }

    // ── what only an own bridge serves ──
    if (own && path === "/tokens/resolved") return reply(200, { tokens: [] });
    if (own && path === "/artifacts") return reply(200, { stories: {} });
    if (path === "/usages") return reply(200, { count: 0, components: [] });
    if (path === "/tokens/figma") return reply(403, { error: "read_only" });
    if (path === "/verify" && method === "POST") return reply(403, { error: "read_only" });
    return reply(404, { error: "Not found" });
  });
  await context.addInitScript(() => {
    window.__opened = [];
    window.open = (u) => { window.__opened.push(String(u)); return null; };
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(HOST + "/");
  await page.waitForTimeout(700);
  const ui = page.frame({ url: /ui\.html/ });
  let shot = 0;
  return {
    page, ui, log, bridge, errors,
    mark: () => log.length,
    async shot(file) { await page.waitForTimeout(250); await page.locator("#ui").screenshot({ path: join(OUT, file + ".png") }); shot++; },
    status: () => ui.locator("#statusText").innerText(),
    text: () => ui.locator("body").innerText(),
    opened: () => ui.evaluate(() => window.__opened),
    field: (label) => ui.getByLabel(label, { exact: true }),
    edit: (label, value) => ui.getByLabel(label, { exact: true }).fill(value),
    async done() {
      const lines = log.map((r) => `${r.method} ${r.url.replace("https://", "")}${r.body ? " " + r.body : ""}`);
      // identical neighbours (polling) are written once with a count
      summary[name] = lines.reduce((out, line) => {
        const last = out.at(-1);
        if (last && last[0] === line) last[1] += 1; else out.push([line, 1]);
        return out;
      }, []).map(([line, n]) => (n > 1 ? `${line}  (x${n})` : line));
      assert.deepEqual(errors, [], `${name}: page errors`);
      // nothing the hosted bridge can't serve is ever asked of it
      assert.deepEqual(log.filter((r) => /bridge\.sorbcloud\.com\/(tokens\/resolved|tokens\/figma|artifacts?|graft|usages|verify(\/figma)?$)/.test(r.url.split("?")[0])).map((r) => r.url), [], `${name}: asked for what it can't serve`);
      await context.close();
    },
  };
}

const REFUSE = { error: "reconnect_required", message: "SERVER WORDS" };
const CONNECTED = {
  "sorb.hasHandshake": "true", "sorb.onboarded": "true", "sorb.apiKey": "sorb_pk_customer",
  "sorb.origin": "https://bridge.sorbcloud.com", "sorb.appUrl": "https://app.example.com",
};

// Nothing personal in any of these requests.
function assertNothingPersonal(log, where) {
  for (const r of log) {
    const all = decodeURIComponent(r.url) + r.body;
    assert.ok(!all.includes("Zelda"), `${where}: name sent in ${r.method} ${r.url}`);
    assert.ok(!all.includes(SECRET) && !all.includes("abcdef"), `${where}: variables sent in ${r.method} ${r.url}`);
  }
}

// ── 1. first open ──────────────────────────────────────────────
{
  const s = await scenario("1 first open");
  await s.shot("1-first-open");
  await tabThrough(s, "first open");
  await s.page.waitForTimeout(5500);             // past a poll interval
  assert.equal(s.log.length, 0, "first open must send nothing");
  await s.ui.locator("#pathConnect").click();
  await s.shot("4-connect-your-own-app");
  await tabThrough(s, "connect your own app");
  assert.equal(s.log.length, 0);
  await s.ui.locator("#connectBack").click();
  await s.ui.locator("#introAdvSummary").click();
  assert.equal(await s.ui.locator("#devEnv").isVisible(), false, "staging hidden");
  await s.shot("x-advanced-open");
  await tabThrough(s, "front door, advanced open");
  assert.ok(s.log.every((r) => /localhost|127\.0\.0\.1/.test(r.url)), "advanced only probes this computer");
  await s.ui.locator("#introAdvSummary").click();
  await s.ui.locator("#introAdvSummary").click({ modifiers: ["Alt"] });
  assert.equal(await s.ui.locator("#devEnv").isVisible(), true, "Alt-click shows the developer switch");
  await s.done();
}

// ── 1b. build without a demo key ───────────────────────────────
{
  const s = await scenario("1b no demo key", { html: SOURCE });
  await s.shot("x-first-open-no-demo-key");
  await s.ui.locator("#pathDemo").click();
  assert.deepEqual(await s.opened(), ["https://try.sorbcloud.com"]);
  assert.equal(s.log.length, 0);
  await s.done();
}

// ── 2, 3, 6, 7. the demo ───────────────────────────────────────
{
  const s = await scenario("2 demo before change");
  await s.ui.locator("#pathDemo").click();
  await s.page.waitForTimeout(600);
  await s.shot("2-demo-before-change");
  await tabThrough(s, "demo before change");
  assert.equal(s.log.length, 0, "demo sends nothing before the store is opened");
  assert.equal(await s.ui.locator("#reconnectBar").isVisible(), false, "no sign-in bar in the demo");

  await s.ui.locator("#demoCta").click();
  await s.page.waitForTimeout(400);
  assert.deepEqual(await s.opened(), ["https://demo.sorbcloud.com/?preview=visitor1"]);
  await s.edit("Main color", "#f26722");
  await s.edit("Corner roundness", "1.5rem");
  await s.field("Corner roundness").blur();
  await s.page.waitForTimeout(700);
  await s.shot("3-demo-live");
  await tabThrough(s, "demo live");
  assert.match(await s.status(), /showing 2 changes/);
  const put = s.log.filter((r) => r.method === "PUT").at(-1);
  assert.equal(JSON.parse(put.body)["bs-primary"], "#f26722");
  assert.equal(JSON.parse(put.body)["bs-primary-rgb"], "242, 103, 34");

  // expired preview → a new one, and the store is opened again with it
  s.bridge.mode = "expired";
  await s.ui.locator("#demoOpenAgain").click();
  await s.page.waitForTimeout(600);
  assert.equal((await s.opened()).at(-1), "https://demo.sorbcloud.com/?preview=visitor2");

  await s.ui.locator("#demoUndo").click();
  await s.page.waitForTimeout(600);
  assert.equal(await s.field("Main color").inputValue(), "#2f5c9e");
  assert.equal(await s.ui.locator("#tb-nav-storybook").isVisible(), false, "Components hidden in demo");

  await s.ui.locator("#demoCta").click();             // "Do this with your own app"
  await s.ui.locator("#connectBack").click();
  assert.match(await s.status(), /Live/);

  await s.page.waitForTimeout(5500);
  await s.ui.locator("#demoLeave").click();
  await s.page.waitForTimeout(400);
  assert.equal(s.log.at(-1).method, "DELETE");
  assert.match(s.log.at(-1).url, /\/preview\/visitor2$/);
  assert.ok(await s.ui.locator("#introScreen").isVisible());
  for (const r of s.log) {
    assert.match(r.url, /^https:\/\/bridge\.sorbcloud\.com\/preview(\/visitor\d)?$/, "demo only touches /preview");
    assert.equal(r.auth, "Bearer sorb_pk_testdemo");
  }
  assertNothingPersonal(s.log, "demo");
  await s.done();
}
{
  const s = await scenario("6 demo busy");
  await s.ui.locator("#pathDemo").click();
  await s.ui.locator("#demoCta").click();
  await s.page.waitForTimeout(400);
  s.bridge.mode = "busy";
  await s.edit("Main color", "#f26722");
  await s.field("Main color").blur();
  await s.page.waitForTimeout(500);
  await s.shot("6-demo-busy");
  await tabThrough(s, "demo busy");
  assert.match(await s.status(), /Demo is busy/);
  assert.match(await s.ui.locator("#demoCta").innerText(), /Trying again in (20|19) seconds/);
  const before = s.mark();
  await s.page.waitForTimeout(3000);
  assert.match(await s.ui.locator("#demoCta").innerText(), /in 1[5-7] seconds/);
  assert.equal(s.log.length, before, "nothing sent while waiting");
  s.bridge.mode = "ok";
  await s.page.waitForTimeout(18000);
  assert.equal(s.log.length, before + 1, "one automatic retry");
  assert.equal(JSON.parse(s.log.at(-1).body)["bs-primary"], "#f26722");
  assert.match(await s.status(), /Live/);
  assert.doesNotMatch(await s.text(), /429|https?:\/\//);
  assertNothingPersonal(s.log, "busy");
  await s.done();
}
{
  const s = await scenario("7 no connection");
  await s.ui.locator("#pathDemo").click();
  await s.ui.locator("#demoCta").click();
  await s.page.waitForTimeout(400);
  s.bridge.mode = "offline";
  await s.edit("Main color", "#f26722");
  await s.field("Main color").blur();
  await s.page.waitForTimeout(700);
  await s.shot("7-no-connection");
  await tabThrough(s, "no connection");
  assert.match(await s.status(), /Can’t reach Sorb/);
  assert.doesNotMatch(await s.text(), /Failed to fetch|https?:\/\//);
  s.bridge.mode = "ok";
  await s.ui.locator("#demoCta").click();
  await s.page.waitForTimeout(500);
  assert.equal(JSON.parse(s.log.at(-1).body)["bs-primary"], "#f26722", "edit kept");
  assert.match(await s.status(), /Live/);
  await s.done();
}

// ── 5. signed in, no app ───────────────────────────────────────
{
  const s = await scenario("5 signed in, no app", {
    restore: {
      "sorb.hasHandshake": "true", "sorb.onboarded": "true", "sorb.apiKey": "sorb_pk_customer",
      "sorb.origin": "https://bridge.sorbcloud.com", "sorb.orgKeyConnected": "true",
    },
  });
  await s.page.waitForTimeout(6000);
  await s.shot("5-signed-in-no-app");
  await tabThrough(s, "signed in, no app");
  assert.ok(await s.ui.locator("#noApp").isVisible());
  assert.match(await s.status(), /no app connected yet/);
  for (const r of s.log) {
    assert.ok(!r.url.includes("Zelda"), "name never in a URL");
    assert.ok(!r.url.includes("/tokens/figma"), "read-only key: variables not sent");
    assert.ok(!/localhost/.test(r.url), "no localhost");
  }
  await s.ui.locator("#noAppUrl").fill("not an address");
  await s.ui.locator("#noAppCheck").click();
  assert.match(await s.ui.locator("#noAppMsg").innerText(), /https:/);
  await s.ui.locator("#noAppDemo").click();
  await s.page.waitForTimeout(400);
  const from = s.mark();
  await s.page.waitForTimeout(6000);
  assert.equal(s.log.length, from, "no polling in the demo");
  await s.ui.locator("#demoLeave").click();
  assert.ok(await s.ui.locator("#noApp").isVisible(), "back to the connected screen");
  await s.done();
}

// ── empty file, connected user with an app ─────────────────────
{
  const s = await scenario("x connected with app", {
    restore: {
      "sorb.hasHandshake": "true", "sorb.onboarded": "true", "sorb.apiKey": "sorb_pk_customer",
      "sorb.origin": "https://bridge.sorbcloud.com", "sorb.appUrl": "https://app.example.com",
    },
  });
  await s.page.evaluate(() => window.sendToPlugin("tokens", { tokens: {}, darkTokens: {}, hasDark: false, source: "figma" }));
  await s.page.waitForTimeout(500);
  await s.shot("x-connected-empty-file");
  await s.page.evaluate(() => window.sendToPlugin("tokens", { tokens: { "bs-primary": "#f26722" }, darkTokens: {}, hasDark: false, source: "figma" }));
  await s.page.waitForTimeout(300);
  s.bridge.publish = REFUSE;
  await s.ui.evaluate(() => document.getElementById("publishTokens").click());
  await s.page.waitForTimeout(600);
  assert.match(await s.ui.locator("#reconnectBar").innerText(), /Sign in again to save to your project/);
  assert.doesNotMatch(await s.text(), /SERVER WORDS|reconnect_required/);
  await s.shot("x-save-needs-reconnect");
  await tabThrough(s, "connected, save refused");
  // sign in again: approved, and the unsaved edit is still there
  s.bridge.poll = { status: "ready", bridgeUrl: "https://bridge.sorbcloud.com", apiKey: "sorb_pk_new", orgId: "o1", appUrl: "https://app.example.com" };
  const before = s.mark();
  await s.ui.locator("#reconnectBtn").click();
  await s.page.waitForTimeout(1500);
  assert.equal(await s.ui.locator("#reconnectBar").isVisible(), false);
  assert.equal(await s.ui.locator("#tkBody input.tk-val").first().inputValue(), "#f26722", "edit kept");
  assert.match(await s.status(), /edits are still here/);
  assert.ok(s.log.length > before);
  await s.ui.locator("#tb-nav-settings").click();
  await s.shot("x-connected-settings");
  await tabThrough(s, "settings");
  assert.equal(await s.ui.locator("#githubUrl").inputValue(), "", "no sorb-demo default");
  await s.done();
}

// ── 8. sign-in waiting, declined, expired, failed ──────────────
{
  const s = await scenario("8 sign-in");
  await s.page.clock.install();
  const code = () => new URL(s.log.filter((r) => r.url.includes("/poll")).at(-1).url).searchParams.get("code");
  const expected = (c) => {
    const d = createHash("sha256").update(c).digest();
    const out = [...d.subarray(0, 6)].map((b) => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[b % 32]).join("");
    return out.slice(0, 3) + " " + out.slice(3);
  };
  const tick = async (ms) => { await s.page.clock.runFor(ms); await s.page.waitForTimeout(150); };
  const start = async () => { await s.ui.locator("#pathSignIn").click(); await tick(100); };

  await s.ui.locator("#pathConnect").click();
  await start();
  const first = code();
  assert.equal(await s.ui.locator("#signInMatch").innerText(), expected(first));
  await s.shot("8-sign-in-waiting");
  await tabThrough(s, "sign-in waiting");
  const opened = await s.page.evaluate(() => window.outbound.filter((m) => m.type === "sorb-open-external").map((m) => m.url));
  assert.deepEqual(opened, [`https://app.sorbcloud.com/plugin-connect?code=${first}`]);

  s.bridge.poll = { status: "error", code: "declined", reason: "<b>server words</b>" };
  await tick(2100);
  assert.ok(await s.ui.locator("#connectFlow").isVisible(), "declined returns to connect");
  assert.match(await s.ui.locator("#connectMsg").innerText(), /declined/);
  assert.doesNotMatch(await s.text(), /server words/);
  await s.shot("8b-sign-in-declined");
  let n = s.log.length;
  await tick(10000);
  assert.equal(s.log.length, n, "declined stops polling");

  s.bridge.poll = { status: "pending" };
  await start();
  const second = code();
  assert.notEqual(second, first, "new code after a decline");
  await tick(5 * 60 * 1000 + 3000);
  assert.match(await s.ui.locator("#signInTitle").innerText(), /expired/);
  assert.equal(await s.ui.locator("#signInMatch").isVisible(), false);
  assert.equal(await s.ui.locator("#signInReopenBtn").evaluate((e) => getComputedStyle(e).backgroundColor), "rgb(242, 103, 34)", "Start again is the main button");
  await s.shot("8c-sign-in-expired");
  await tabThrough(s, "sign-in expired");
  n = s.log.length;
  await tick(10000);
  assert.equal(s.log.length, n, "expiry stops polling");

  await s.ui.locator("#signInReopenBtn").click();          // "Start again"
  await tick(100);
  const third = code();
  assert.notEqual(third, second, "new code after expiry");
  assert.equal(await s.ui.locator("#signInMatch").innerText(), expected(third));

  s.bridge.poll = { status: "error", code: "pairing_failed", reason: "boom" };
  await tick(2100);
  assert.match(await s.ui.locator("#signInTitle").innerText(), /didn’t finish/);
  await s.ui.locator("#signInCancelBtn").click();

  s.bridge.poll = { status: "pending" };
  await start();
  assert.notEqual(code(), third, "new code after a failure");
  await s.ui.locator("#signInCancelBtn").click();
  n = s.log.length;
  await tick(10000);
  assert.equal(s.log.length, n, "cancel stops polling");
  assertNothingPersonal(s.log, "sign-in");
  await s.done();
}

// ── org key: only sorb_pk_, and never in the address ───────────
{
  const s = await scenario("14 org key refused");
  await s.ui.locator("#introAdvSummary").click();
  await s.ui.locator("#pathOrgKey").click();
  await s.page.waitForTimeout(500);
  const before = s.mark();
  for (const bad of ["sorb_sk_SECRETVALUE", "sorb_ag_x", "nonsense", "sorb_pk_a b"]) {
    await s.ui.locator("#orgKeyInput").fill(bad);
    await s.ui.locator("#orgKeyConnectBtn").click();
    await s.page.waitForTimeout(200);
    assert.match(await s.ui.locator("#orgKeyReceipt").innerText(), /starts with sorb_pk_/);
  }
  assert.equal(s.log.length, before, "a key of another kind is never sent");
  await s.ui.locator("#orgKeyInput").fill("sorb_pk_goodkey");
  await s.ui.locator("#orgKeyConnectBtn").click();
  await s.page.waitForTimeout(1200);
  const sent = s.log.find((r) => r.url.includes("/api/orgs/resolve"));
  assert.equal(sent.auth, "Bearer sorb_pk_goodkey");
  assert.ok(!s.log.some((r) => r.url.includes("sorb_pk_") || r.url.includes("sorb_sk_")), "no key in any address");
  await s.done();
}

// ── edit while the store is still opening ──────────────────────
{
  const s = await scenario("2b edit while opening");
  s.bridge.createDelay = 1500;
  await s.ui.locator("#pathDemo").click();
  await s.ui.locator("#demoCta").click();
  await s.page.waitForTimeout(200);
  await s.edit("Main color", "#f26722");
  await s.field("Main color").blur();
  await s.page.waitForTimeout(2200);
  assert.deepEqual(s.log.map((r) => r.method), ["POST", "PUT"]);
  assert.equal(JSON.parse(s.log[1].body)["bs-primary"], "#f26722");
  assert.match(await s.status(), /showing 1 change/);
  await s.done();
}

// ── log out stops the running preview ──────────────────────────
for (const [name, mode] of [["16 log out", "ok"], ["16b log out, delete hangs", "hang"]]) {
  const s = await scenario(name, { restore: CONNECTED });
  s.bridge.tokens = { "bs-primary": "#2f5c9e" };
  await s.page.waitForTimeout(500);
  await s.ui.evaluate(() => document.getElementById("preview").click());
  await s.page.waitForTimeout(800);
  s.bridge.deleteHangs = mode === "hang";
  await s.ui.locator("#tb-nav-settings").click();
  await s.ui.locator("#logOutBtn").click();
  if (await s.ui.locator("#introScreen").isHidden()) await s.ui.locator("#logOutBtn").click();   // two-click confirm
  await s.page.waitForTimeout(500);
  const del = s.log.filter((r) => r.method === "DELETE");
  assert.equal(del.length, 1, "the preview is deleted");
  assert.match(del[0].url, /\/preview\/visitor1$/);
  assert.equal(del[0].auth, "Bearer sorb_pk_customer");
  assert.ok(await s.ui.locator("#introScreen").isVisible(), "logged out");
  assert.ok(await s.page.evaluate(() => outbound.some((m) => m.type === "sorb-clear")), "stored settings cleared");
  await s.done();
}

// ── server words are shown as text; no developer text ─────────
{
  const s = await scenario("17 names from the server", { restore: CONNECTED, savedTokens: { "bs-primary": "#2f5c9e" } });
  s.bridge.publish = { ok: true, count: 1, version: 3, tokenSetName: '<img src=x onerror="window.__pwned=1">' };
  await s.page.waitForTimeout(800);
  await s.ui.evaluate(() => document.getElementById("publishTokens").click());
  await s.page.waitForTimeout(600);
  assert.match(await s.status(), /<img src=x/);
  assert.equal(await s.ui.locator("#statusText img").count(), 0);
  await s.page.evaluate(() => window.sendToPlugin("sync-result", { created: 1, updated: 0, collection: '<img src=x onerror="window.__pwned=1">' }));
  await s.page.waitForTimeout(300);
  assert.equal(await s.ui.locator("#statusText img").count(), 0);
  assert.equal(await s.ui.evaluate(() => window.__pwned), undefined);
  await s.done();
}
for (const old of ["drift flag(s)", "DTCG tokens (", "can’t reach your app", "Set Bridge origin", "Resolved token map", "Loaded committed tokens", "Fetching resolved"]) {
  assert.ok(!SOURCE.includes(old), `developer text still there: ${old}`);
}

// ── kept edits: cancel, then sign in from Connect; then another project ──
for (const [name, answer] of [
  ["18 edits, same project", { orgId: "o1", projectId: "p1" }],
  ["18b edits, another project", { orgId: "o2", projectId: "p2" }],
  ["18c edits, server gives no project id", { orgId: "o1" }],
]) {
  const s = await scenario(name, { restore: CONNECTED });
  s.bridge.tokens = { "bs-primary": "#2f5c9e" };
  s.bridge.resolve = answer.projectId ? { orgId: "o1", projectId: "p1" } : { orgId: "o1" };
  await s.page.waitForTimeout(800);
  await s.ui.evaluate(() => document.getElementById("committed").click());
  await s.page.waitForTimeout(400);
  const field = s.ui.locator("#tkBody input.tk-val").first();
  await field.fill("#f26722"); await field.blur();
  s.bridge.publish = REFUSE;
  await s.ui.evaluate(() => document.getElementById("publishTokens").click());
  await s.page.waitForTimeout(500);
  await s.ui.locator("#reconnectBtn").click();
  await s.page.waitForTimeout(400);
  await s.ui.locator("#signInCancelBtn").click();
  // the other way in: Connect → Sign in with your browser
  s.bridge.tokens = { "bs-primary": "#000000" };   // what a plain sign-in would load over the edit
  s.bridge.poll = { status: "ready", bridgeUrl: "https://bridge.sorbcloud.com", apiKey: "sorb_pk_new", appUrl: "https://app.example.com", ...answer };
  await s.ui.locator("#pathSignIn").click();
  await s.page.waitForTimeout(2000);
  assert.equal(await field.inputValue(), "#f26722", "edit kept");
  const bar = s.ui.locator("#otherBar");
  if (name.startsWith("18 ")) {
    assert.equal(await bar.isVisible(), false, "same project: no question");
  } else {
    assert.ok(await bar.isVisible());
    assert.match(await bar.innerText(), answer.projectId ? /different project/ : /right project/);
    await s.shot(answer.projectId ? "x-other-project" : "x-check-project");
    s.bridge.publish = { ok: true, count: 1, version: 2 };
    const n = s.log.length;
    await s.ui.evaluate(() => document.getElementById("publishTokens").click());
    await s.page.waitForTimeout(400);
    assert.ok(!s.log.slice(n).some((r) => r.url.includes("publish-tokens")), "nothing saved before the choice");
    await tabThrough(s, name);
    if (answer.projectId) {
      await s.ui.locator("#otherKeep").click();
      await s.ui.evaluate(() => document.getElementById("publishTokens").click());
      await s.page.waitForTimeout(500);
      // the other project has saved tokens of its own: asked once more
      assert.match(await s.ui.locator("#otherText").innerText(), /haven’t loaded/);
      await s.ui.locator("#otherLoad").click();
      await s.page.waitForTimeout(700);
      const saved = s.log.filter((r) => r.url.includes("publish-tokens")).at(-1);
      assert.equal(saved.auth, "Bearer sorb_pk_new");
      assert.equal(JSON.parse(saved.body).tokens["bs-primary"], "#f26722");
    } else {
      await s.ui.locator("#otherLoad").click();
      assert.equal(await field.inputValue(), "#f26722", "one click discards nothing");
      await s.ui.locator("#otherLoad").click();
      await s.page.waitForTimeout(500);
      assert.equal(await s.ui.locator("#tkBody input.tk-val").first().inputValue(), "#000000");
      assert.equal(await bar.isVisible(), false);
    }
  }
  await s.done();
}

// ── no app address in the sign-in reply: a typed one is kept ──
{
  const s = await scenario("18d edits, no address in reply", { restore: CONNECTED });
  s.bridge.tokens = { "bs-primary": "#2f5c9e" };
  await s.page.waitForTimeout(800);
  await s.ui.evaluate(() => document.getElementById("committed").click());
  await s.page.waitForTimeout(400);
  const field = s.ui.locator("#tkBody input.tk-val").first();
  await field.fill("#f26722"); await field.blur();
  s.bridge.publish = REFUSE;
  await s.ui.evaluate(() => document.getElementById("publishTokens").click());
  await s.page.waitForTimeout(500);
  s.bridge.poll = { status: "ready", bridgeUrl: "https://bridge.sorbcloud.com", apiKey: "sorb_pk_new", orgId: "o1" };
  await s.ui.locator("#reconnectBtn").click();
  await s.page.waitForTimeout(2000);
  assert.ok(await s.ui.locator("#otherBar").isVisible());
  assert.equal(await s.ui.locator("#appUrl").inputValue(), "https://app.example.com", "address kept");
  assert.equal(await s.ui.locator("#noApp").isVisible(), false);
  await s.done();
}

// ── org key and invite, with edits and no way to load tokens ──
for (const name of ["19 edits, org key", "20 edits, invite"]) {
  const s = await scenario(name, { restore: CONNECTED });
  s.bridge.tokens = { "bs-primary": "#2f5c9e" };
  await s.page.waitForTimeout(800);
  await s.ui.evaluate(() => document.getElementById("committed").click());
  await s.page.waitForTimeout(400);
  const field = s.ui.locator("#tkBody input.tk-val").first();
  await field.fill("#f26722"); await field.blur();
  s.bridge.latestBroken = true;
  s.bridge.resolve = { orgId: "o2" };
  await s.ui.locator("#tb-nav-settings").click();
  await s.ui.locator("#logOutBtn").click();            // the edits are still in memory
  if (await s.ui.locator("#introScreen").isHidden()) await s.ui.locator("#logOutBtn").click();
  await s.ui.locator("#introAdvSummary").click();
  if (name.startsWith("19")) {
    await s.ui.locator("#pathOrgKey").click();
    await s.ui.locator("#orgKeyInput").fill("sorb_pk_other");
    await s.ui.locator("#orgKeyConnectBtn").click();
  } else {
    const blob = Buffer.from(JSON.stringify({ v: 1, origin: "https://bridge.sorbcloud.com", appUrl: "https://other.example.com", pk: "sorb_pk_other", namespace: "other" })).toString("base64url");
    await s.ui.locator("#pathPasteInvite").click();
    await s.ui.locator("#inviteInput").fill("sorb://handshake/" + blob);
    await s.ui.locator("#redeemBtn").click();
  }
  await s.page.waitForTimeout(2000);
  assert.ok(await s.ui.locator("#otherBar").isVisible(), "asks before saving");
  assert.equal(await field.inputValue(), "#f26722");
  s.bridge.publish = { ok: true, count: 1, version: 2 };
  const n = s.log.length;
  await s.ui.evaluate(() => document.getElementById("publishTokens").click());
  await s.page.waitForTimeout(500);
  assert.ok(!s.log.slice(n).some((r) => r.url.includes("publish-tokens")), "nothing saved without the choice");
  assert.equal(await s.ui.locator("#otherKeep").innerText(), "Keep my edits");
  await s.done();
}

// ── the hosted journey: new account, nothing saved ─────────────
const sendFigma = (s, tokens, source) => s.page.evaluate(([tokens, source]) => window.sendToPlugin("tokens", { tokens, darkTokens: {}, hasDark: false, source }), [tokens, source]);
const persisted = (s) => s.page.evaluate(() => window.outbound.filter((m) => m.type === "sorb-persist").at(-1).data);
const values = (s) => s.ui.locator("#tkBody input.tk-val").evaluateAll((els) => els.map((e) => e.value));
{
  let saved, settings;
  {
    const s = await scenario("21 new account, empty project");
    await s.ui.locator("#pathConnect").click();
    s.bridge.poll = { status: "ready", bridgeUrl: "https://bridge.sorbcloud.com", apiKey: "sorb_pk_me", orgId: "o1", projectId: "p1", appUrl: "https://app.example.com" };
    await s.ui.locator("#pathSignIn").click();
    await s.page.waitForTimeout(2500);
    assert.deepEqual(await values(s), ["#abcdef"], "the variables on screen are not wiped by an empty project");
    assert.doesNotMatch(await s.status(), /Loaded|Updated/);
    await s.page.waitForTimeout(16000);                    // past a background check
    assert.deepEqual(await values(s), ["#abcdef"]);
    const field = s.ui.locator("#tkBody input.tk-val").first();
    await field.fill("#f26722"); await field.blur();
    await s.ui.evaluate(() => document.getElementById("preview").click());
    await s.page.waitForTimeout(600);
    assert.match((await s.opened()).at(-1), /app\.example\.com\?preview=visitor1/);
    await s.ui.evaluate(() => document.getElementById("publishTokens").click());
    await s.page.waitForTimeout(600);
    assert.match(await s.status(), /Saved 1 tokens/);
    saved = s.bridge.tokens; settings = await persisted(s);
    await s.done();
  }
  {
    const s = await scenario("21b reopened", { restore: settings, savedTokens: saved });
    await s.page.waitForTimeout(1500);
    await sendFigma(s, { [SECRET]: "#abcdef" }, "open");    // a late opening message
    await s.page.waitForTimeout(500);
    assert.deepEqual(await values(s), ["#f26722"], "saved values are back");
    // "Sync from Figma now" gives the file's values and keeps them
    await s.ui.evaluate(() => document.getElementById("mmSyncNow").click());
    await sendFigma(s, { [SECRET]: "#abcdef" }, "manual");
    await s.page.waitForTimeout(800);
    assert.deepEqual(await values(s), ["#abcdef"]);
    await s.done();
  }
}
{
  const s = await scenario("22 empty project, no variables", { restore: CONNECTED });
  await sendFigma(s, {}, "figma");
  await s.page.waitForTimeout(300);
  await sendFigma(s, {}, "manual");
  await s.ui.evaluate(() => document.getElementById("committed").click());
  await s.page.waitForTimeout(600);
  // the opening variables stay: a file answer of {} and a project answer of {} wipe nothing
  assert.deepEqual(await values(s), ["#abcdef"]);
  await s.done();
}
{
  const s = await scenario("22b nothing anywhere", { restore: CONNECTED, noVariables: true });
  await s.page.waitForTimeout(1500);
  assert.match(await s.ui.locator("#tkBody").innerText(), /This file has no variables/);
  assert.equal(await s.ui.locator("#ctaLabel").innerText(), "Sync from Figma now");
  assert.doesNotMatch(await s.status(), /In sync/);
  await s.shot("x-empty-no-variables");
  const before = await s.page.evaluate(() => window.outbound.filter((m) => m.type === "reload-tokens").length);
  await s.ui.locator("#cta").click();
  await s.page.waitForTimeout(300);
  assert.equal(await s.page.evaluate(() => window.outbound.filter((m) => m.type === "reload-tokens").length), before + 1);
  await sendFigma(s, {}, "manual");
  await s.page.waitForTimeout(200);
  assert.match(await s.status(), /no variables/);
  assert.doesNotMatch(await s.text(), /Loaded/);
  await sendFigma(s, { "bs-primary": "#112233" }, "manual");
  await s.page.waitForTimeout(400);
  assert.deepEqual(await values(s), ["#112233"]);
  await s.done();
}

// ── own bridge: opening keeps the file's variables ─────────────
{
  const s = await scenario("26 own bridge reopen", {
    restore: { ...CONNECTED, "sorb.apiKey": "", "sorb.origin": "http://localhost:7777" },
    savedTokens: { "bs-primary": "#000000" },
  });
  await s.page.waitForTimeout(1500);
  assert.deepEqual(await values(s), ["#abcdef"]);
  await s.done();
}

// ── a bridge found on this computer gets no cloud key ──────────
for (const name of ["23 found bridge", "23b found bridge, with edits"]) {
  const s = await scenario(name, { restore: CONNECTED });
  s.bridge.tokens = { "bs-primary": "#2f5c9e" };
  await s.page.waitForTimeout(1500);
  if (name.startsWith("23b")) {
    const field = s.ui.locator("#tkBody input.tk-val").first();
    await field.fill("#f26722"); await field.blur();
  }
  await s.ui.locator("#tb-nav-settings").click();
  await s.ui.locator("#logOutBtn").click();
  if (await s.ui.locator("#introScreen").isHidden()) await s.ui.locator("#logOutBtn").click();
  await s.ui.locator("#introAdvSummary").click();
  await s.page.waitForTimeout(800);
  const from = s.mark();
  await s.ui.locator("#discoverConnectBtn").click();
  await s.page.waitForTimeout(1500);
  for (const r of s.log.slice(from)) {
    if (/localhost|127\.0\.0\.1/.test(r.url)) assert.equal(r.auth, "", `key sent to ${r.url}`);
  }
  assert.equal(await s.ui.locator("#apiKey").inputValue(), "");
  assert.equal(await s.ui.locator("#otherBar").isVisible(), name.startsWith("23b"));
  if (name.startsWith("23b")) assert.deepEqual(await values(s), ["#f26722"]);
  await s.done();
}

// ── hosted: invite a developer = the message for your developer ─
{
  const s = await scenario("24 invite a developer, hosted");
  s.bridge.noLocal = true;
  await openAdvanced(s, "#pathInviteDev");
  assert.match(await s.ui.locator("#inviteMsg").innerText(), /add Sorb to our React app/);
  assert.doesNotMatch(await s.ui.locator("#inviteFlow").innerText(), /npm|sorb dev|handshake|invite to paste/);
  await s.shot("x-invite-developer");
  await s.ui.locator("#inviteCopyBtn").click();
  await s.page.waitForTimeout(300);
  assert.equal(await s.ui.locator("#inviteReturnInput").isVisible(), false);
  await s.done();
}

// ── org key for the same project: no question ──────────────────
{
  const s = await scenario("25 org key, same project", { restore: CONNECTED });
  s.bridge.tokens = { "bs-primary": "#2f5c9e" };
  s.bridge.resolve = { orgId: "o1", projectId: "p1" };
  await s.page.waitForTimeout(1500);
  const field = s.ui.locator("#tkBody input.tk-val").first();
  await field.fill("#f26722"); await field.blur();
  await s.ui.locator("#tb-nav-settings").click();
  await s.ui.locator("#logOutBtn").click();
  if (await s.ui.locator("#introScreen").isHidden()) await s.ui.locator("#logOutBtn").click();
  await s.ui.locator("#introAdvSummary").click();
  await s.ui.locator("#pathOrgKey").click();
  await s.ui.locator("#orgKeyInput").fill("sorb_pk_other");
  await s.ui.locator("#orgKeyConnectBtn").click();
  await s.page.waitForTimeout(2000);
  assert.equal(await s.ui.locator("#otherBar").isVisible(), false);
  assert.deepEqual(await values(s), ["#f26722"]);
  await s.done();
}

// ── 9. approve, open again, close mid-wait ─────────────────────
const codeOf = (log) => new URL(log.filter((r) => r.url.includes("/poll")).at(-1).url).searchParams.get("code");
const openedSignIn = (s) => s.page.evaluate(() => window.outbound.filter((m) => m.type === "sorb-open-external").map((m) => m.url));
const TOKENS = { "bs-primary": "#2f5c9e" };
{
  const s = await scenario("9 sign-in approved");
  s.bridge.tokens = TOKENS;
  await s.ui.locator("#pathConnect").click();
  await s.ui.locator("#pathSignIn").click();
  await s.page.waitForTimeout(500);
  await s.ui.locator("#signInReopenBtn").click();
  await s.page.waitForTimeout(200);
  const urls = await openedSignIn(s);
  assert.equal(urls.length, 2);
  assert.equal(urls[0], urls[1], "opening again keeps the same code while it is live");
  s.bridge.poll = { status: "ready", bridgeUrl: "https://bridge.sorbcloud.com", apiKey: "sorb_pk_plugin", orgId: "o1", appUrl: "https://app.example.com" };
  await s.page.waitForTimeout(3500);
  assert.equal(await s.ui.locator("#signInFlow").isVisible(), false);
  assert.equal(await s.ui.locator("#apiKey").inputValue(), "sorb_pk_plugin");
  assert.equal(await s.ui.locator("#appUrl").inputValue(), "https://app.example.com");
  assert.ok(s.log.some((r) => r.url.endsWith("/tokens/latest") && r.auth === "Bearer sorb_pk_plugin"));
  assert.ok(s.log.filter((r) => r.url.includes("/api/plugin-connect/")).every((r) => !r.auth));
  for (const r of s.log) assert.ok(!r.url.includes("Zelda"));
  const polls = () => s.log.filter((r) => r.url.includes("/poll")).length;
  const done = polls();
  await s.page.waitForTimeout(4500);
  assert.equal(polls(), done, "polling stops after approval");
  await s.done();
}
{
  const s = await scenario("10 closed mid-wait");
  await s.ui.locator("#pathConnect").click();
  await s.ui.locator("#pathSignIn").click();
  await s.page.waitForTimeout(2500);
  const first = codeOf(s.log);
  await s.page.evaluate(() => document.getElementById("ui").remove());   // Figma destroys the iframe
  const n = s.mark();
  await s.page.waitForTimeout(5000);
  assert.equal(s.log.length, n, "nothing is sent after the panel closes");
  await s.page.reload();                                                   // open the plugin again
  await s.page.waitForTimeout(800);
  const ui = s.page.frame({ url: /ui\.html/ });
  assert.ok(await ui.locator("#introScreen").isVisible());
  await ui.locator("#pathConnect").click();
  await ui.locator("#pathSignIn").click();
  await s.page.waitForTimeout(600);
  assert.notEqual(codeOf(s.log), first, "a new code after reopening");
  await ui.locator("#signInCancelBtn").click();
  await s.done();
}

// ── 11. invite, org key, manual setup ──────────────────────────
async function openAdvanced(s, item) {
  await s.ui.locator("#introAdvSummary").click();
  await s.ui.locator(item).click();
}
{
  const s = await scenario("11 invite");
  s.bridge.tokens = TOKENS;
  await openAdvanced(s, "#pathPasteInvite");
  await tabThrough(s, "paste an invite");
  await s.ui.locator("#inviteInput").fill("nonsense");
  await s.ui.locator("#redeemBtn").click();
  assert.match(await s.ui.locator("#redeemReceipt").innerText(), /doesn.t look like a Sorb invite/);
  const blob = Buffer.from(JSON.stringify({ v: 1, origin: "http://localhost:7777", appUrl: "http://localhost:5173", namespace: "acme" })).toString("base64url");
  await s.ui.locator("#inviteInput").fill("sorb://handshake/" + blob);
  await s.ui.locator("#redeemBtn").click();
  await s.page.waitForTimeout(1800);
  assert.ok(await s.ui.locator("#view-tokens").isVisible());
  assert.equal(await s.ui.locator("#tkBody input.tk-val").first().inputValue(), "#2f5c9e");
  await s.shot("x-invite-connected");
  await s.done();
}
{
  const s = await scenario("12 invite a developer");
  await openAdvanced(s, "#pathInviteDev");
  await s.page.waitForTimeout(600);
  await tabThrough(s, "invite a developer");
  await s.ui.locator("#inviteBack").click();
  await s.ui.locator("#pathInviteDev").click();          // after the bridge on this computer was found
  assert.match(await s.ui.locator("#inviteMsg").innerText(), /sorb handshake/);
  await s.ui.locator("#inviteCopyBtn").click();
  await s.page.waitForTimeout(300);
  assert.ok(await s.ui.locator("#inviteReturnInput").isVisible());
  await s.ui.locator("#inviteBack").click();
  assert.ok(await s.ui.locator("#introScreen").isVisible());
  await s.done();
}
// NB: the router does not enforce CORS on mocked replies, so this checks the
// plugin's side only.
{
  const s = await scenario("13 org key");
  s.bridge.tokens = TOKENS;
  await openAdvanced(s, "#pathOrgKey");
  await tabThrough(s, "org key");
  await s.ui.locator("#orgKeyConnectBtn").click();
  assert.match(await s.ui.locator("#orgKeyReceipt").innerText(), /Paste your org key/);
  await s.ui.locator("#orgKeyInput").fill("sorb_pk_org");
  await s.ui.locator("#orgKeyConnectBtn").click();
  await s.page.waitForTimeout(1800);
  assert.ok(await s.ui.locator("#view-tokens").isVisible());
  await s.done();
}
{
  const s = await scenario("15 manual setup");
  s.bridge.tokens = TOKENS;
  await openAdvanced(s, "#pathAdvanced");
  await s.shot("x-manual-step1");
  await tabThrough(s, "manual setup step 1");
  await s.ui.locator("#obStep1 input").fill("http://localhost:7777");
  await s.ui.locator("#obStep1Next").click();
  await s.page.waitForTimeout(600);
  await s.ui.locator("#obStep2 input").fill("http://localhost:5173");
  await s.ui.locator("#obStep2Next").click();
  await s.page.waitForTimeout(1200);
  assert.match(await s.ui.locator("#obStep3Status").innerText(), /1 token loaded/);
  await s.ui.locator("#obStep3Next").click();
  await s.ui.locator("#obStep4Preview").click();
  await s.page.waitForTimeout(1500);
  assert.match((await s.opened()).at(-1), /^http:\/\/localhost:5173\?preview=visitor1$/);
  assert.equal(await s.ui.locator("#obOverlay").count(), 0);
  await s.done();
}

// ── hosted bridge: what it can't serve is not offered ──────────
{
  const s = await scenario("27 hosted extras", { restore: CONNECTED, savedTokens: TOKENS });
  await s.page.waitForTimeout(1500);
  for (const id of ["#tb-nav-storybook", ".tk-uses", "#graftPanel"]) assert.equal(await s.ui.locator(id).first().isVisible(), false, id);
  await s.ui.locator("#moreBtn").click();
  for (const id of ["#mmSyncVars", "#mmApplyTheme"]) assert.equal(await s.ui.locator(id).isVisible(), false, id);
  assert.ok(await s.ui.locator("#mmSyncNow").isVisible());
  await s.shot("x-hosted-menu");
  await s.ui.locator("#moreBtn").click();
  await s.ui.locator("#tkBody tr:has(input.tk-val)").first().hover(); await s.page.waitForTimeout(900);
  assert.doesNotMatch(await s.ui.locator("#tkHovercard").innerText().catch(() => ""), /binding/);
  await tabThrough(s, "hosted token list");
  await s.page.evaluate(() => sendToPlugin("sorb-verify", { storyId: "a--b", bbox: {}, meta: {} }));
  await s.page.waitForTimeout(300);
  await s.shot("x-hosted-tokens");
  await s.ui.locator("#tb-nav-settings").click();
  await s.ui.locator("#advSettings > summary").click();
  for (const id of ["#storybookUrl", "#labelToggle"]) assert.equal(await s.ui.locator(id).isVisible(), false, id);
  await s.shot("x-hosted-settings");
  await tabThrough(s, "hosted settings");
  assert.doesNotMatch(Object.values(tabReport["hosted settings"]).join("\n"), /Storybook|Components|inserted/);
  assert.ok(s.log.some((r) => r.url.endsWith("/verify/activity")), "teammate activity still asked");
  await s.done();
}
{
  const s = await scenario("28 own bridge extras", {
    restore: { ...CONNECTED, "sorb.apiKey": "", "sorb.origin": "http://localhost:7777" }, savedTokens: TOKENS, noVariables: true,
  });
  await s.page.waitForTimeout(1500);
  assert.ok(await s.ui.locator("#tb-nav-storybook").isVisible());
  assert.ok(s.log.some((r) => r.url.endsWith("/tokens/resolved")));
  await s.ui.locator("#moreBtn").click();
  for (const id of ["#mmSyncVars", "#mmApplyTheme"]) assert.ok(await s.ui.locator(id).isVisible(), id);
  await s.done();
}

// ── the database goes down ─────────────────────────────────────
const notClaimed = async (s, where) => assert.doesNotMatch(await s.status(), /In sync|Loaded|Updated|Saved|Connected|Preview live/, where);
const SAVED = { [SECRET]: "#f26722" };
{
  const s = await scenario("29 down at load", { restore: CONNECTED, savedTokens: SAVED, latestDown: true });
  await s.page.waitForTimeout(2500);
  assert.match(await s.status(), /(Can|Couldn)’t load your (project’s )?tokens/);
  assert.deepEqual(await values(s), ["#abcdef"], "the file's variables stay");
  assert.doesNotMatch(await s.text(), /Nothing saved yet|no tokens yet/);
  await s.shot("x-database-down");
  s.bridge.db = true;
  await s.page.waitForTimeout(7000);
  assert.deepEqual(await values(s), SAVED_VALUES, "recovered by itself");
  assert.doesNotMatch(await s.status(), /Can’t/);
  await s.done();
}
{
  const s = await scenario("29b down at load, no variables", { restore: CONNECTED, savedTokens: SAVED, latestDown: true, noVariables: true });
  await s.page.waitForTimeout(2500);
  assert.match(await s.text(), /Can’t load your tokens/);
  assert.doesNotMatch(await s.text(), /Nothing saved yet|no tokens yet/);
  s.bridge.db = true;
  await s.page.waitForTimeout(7000);
  assert.deepEqual(await values(s), SAVED_VALUES);
  await s.done();
}
{
  const s = await scenario("30 down while open", { restore: CONNECTED, savedTokens: SAVED });
  await s.page.waitForTimeout(1500);
  const field = s.ui.locator("#tkBody input.tk-val").first();
  s.bridge.db = false;
  await s.page.waitForTimeout(17000);
  assert.match(await s.status(), /(Can|Couldn)’t load your (project’s )?tokens/);
  await field.fill("#0a0a0a"); await field.blur();
  // during a save
  await s.ui.evaluate(() => document.getElementById("publishTokens").click()); await s.page.waitForTimeout(700);
  await notClaimed(s, "save while down");
  assert.equal(await field.inputValue(), "#0a0a0a");
  s.bridge.db = true;
  await s.page.waitForTimeout(7000);
  assert.equal(await field.inputValue(), "#0a0a0a", "recovery keeps the edit");
  assert.doesNotMatch(await s.status(), /Can’t/);
  await s.done();
}
{
  const s = await scenario("31 down before sign-in");
  s.bridge.db = false;
  await s.ui.locator("#pathConnect").click(); await s.ui.locator("#pathSignIn").click();
  await s.page.waitForTimeout(2500);
  assert.doesNotMatch(await s.text(), /You’re set|Connected to|Loaded/);
  await s.shot("x-down-before-sign-in");
  console.log("sign-in while down shows:", (await s.ui.locator("#signInFlow").innerText().catch(() => "")).replace(/\n+/g, " | "));
  await s.done();
}

// ── a save does not come back as news; a teammate's never overwrites ──
{
  const s = await scenario("33 own save", { restore: { ...CONNECTED, "sorb.lastTokenSnapshot": "{}", "sorb.lastTokenHash": "fnv-0" }, savedTokens: SAVED });
  await s.page.waitForTimeout(1500);
  assert.doesNotMatch(await s.status(), /Drift/, "an empty snapshot is no baseline");
  const field = s.ui.locator("#tkBody input.tk-val").first();
  await field.fill("#0a0a0a"); await field.blur();
  await s.ui.evaluate(() => document.getElementById("publishTokens").click());
  await s.page.waitForTimeout(17000);
  assert.doesNotMatch(await s.status(), /Updated|New tokens|Drift/);
  // a teammate saves while there is an unsaved edit
  await field.fill("#111111"); await field.blur();
  s.bridge.tokens = { [SECRET]: "#222222" };
  await s.page.waitForTimeout(17000);
  assert.equal(await field.inputValue(), "#111111");
  assert.match(await s.status(), /New tokens on the project/);
  await s.done();
}
{
  // typed while the teammate's version was on its way
  const s = await scenario("34 edit during load", { restore: CONNECTED, savedTokens: SAVED });
  await s.page.waitForTimeout(1500);
  const field = s.ui.locator("#tkBody input.tk-val").first();
  s.bridge.tokens = { [SECRET]: "#222222" }; s.bridge.latestDelay = 1500;
  await s.ui.evaluate(() => { maybeCloudRefreshCheck(); });
  await s.page.waitForTimeout(1800);            // the first answer is in; the load's own read is running
  await field.fill("#111111"); await field.blur();
  await s.page.waitForTimeout(3000);
  assert.equal(await field.inputValue(), "#111111");
  await s.done();
}

// ── never put old values back over someone else's save ─────────
const saves = (s) => s.log.filter((r) => r.url.includes("publish-tokens")).map((r) => JSON.parse(r.body).tokens);
const save = async (s) => { await s.ui.evaluate(() => document.getElementById("publishTokens").click()); await s.page.waitForTimeout(700); };
const row = (s, name) => s.ui.getByLabel(name + " value", { exact: true });
const TWO = { colour: "#0000ff", gap: "4px" };
for (const choice of ["load theirs", "save mine"]) {
  const s = await scenario("35 " + choice, { restore: CONNECTED, savedTokens: TWO });
  await s.page.waitForTimeout(1200);
  await row(s, "gap").fill("8px"); await row(s, "gap").blur();
  if (choice === "load theirs") { await row(s, "colour").fill("#ff0000"); await row(s, "colour").blur(); }
  s.bridge.tokens = { colour: "#ffff00", gap: "4px" };          // a teammate saves
  await save(s);
  assert.equal(saves(s).length, 0, "nothing saved without asking");
  assert.match(await s.ui.locator("#otherText").innerText(), /Someone saved newer tokens to this project/);
  await s.shot("x-someone-saved-newer");
  await tabThrough(s, "someone saved newer");
  if (choice === "load theirs") {
    await s.ui.locator("#otherKeep").click(); await s.page.waitForTimeout(500);
    assert.equal(await row(s, "colour").inputValue(), "#ff0000", "both changed: mine shown");
    assert.match(await s.ui.locator("#tkBody").innerText(), /was #ffff00/, "their value as the was value");
    await s.shot("x-loaded-theirs");
    assert.equal(saves(s).length, 0);
    await save(s);
    assert.deepEqual(saves(s), [{ colour: "#ff0000", gap: "8px" }]);
  } else {
    await s.ui.locator("#otherLoad").click(); await s.page.waitForTimeout(900);
    assert.deepEqual(saves(s), [{ colour: "#0000ff", gap: "8px" }]);
  }
  assert.ok(await s.ui.locator("#otherBar").isHidden());
  await s.done();
}
{
  const s = await scenario("36 only gap edited", { restore: CONNECTED, savedTokens: TWO });
  await s.page.waitForTimeout(1200);
  await row(s, "gap").fill("8px"); await row(s, "gap").blur();
  s.bridge.tokens = { colour: "#ffff00", gap: "4px" };
  await save(s);
  await s.ui.locator("#otherKeep").click(); await s.page.waitForTimeout(500);
  await save(s);
  assert.deepEqual(saves(s), [{ colour: "#ffff00", gap: "8px" }], "the teammate's colour survives");
  // read fails before a save: nothing is sent
  await row(s, "gap").fill("12px"); await row(s, "gap").blur();
  s.bridge.latestBroken = true;
  await save(s);
  assert.equal(saves(s).length, 1);
  assert.match(await s.status(), /Not saved|Can’t load/);
  assert.equal(await row(s, "gap").inputValue(), "12px");
  await s.done();
}
{
  const s = await scenario("37 reopen in an outage, then save", { restore: CONNECTED, savedTokens: { [SECRET]: "#f26722", gap: "4px" }, latestDown: true });
  await s.page.waitForTimeout(2000);
  await row(s, SECRET).fill("#123456"); await row(s, SECRET).blur();
  s.bridge.db = true;
  await s.page.waitForTimeout(7000);
  await save(s);
  assert.equal(saves(s).length, 0);
  assert.match(await s.ui.locator("#otherText").innerText(), /haven’t loaded/);
  await s.ui.locator("#otherKeep").click(); await s.page.waitForTimeout(500);
  await save(s);
  assert.deepEqual(saves(s), [{ [SECRET]: "#123456", gap: "4px" }]);
  await s.done();
}
{
  const s = await scenario("38 which values are shown", { restore: CONNECTED, savedTokens: { [SECRET]: "#f26722" } });
  await s.page.waitForTimeout(1200);
  await s.ui.evaluate(() => { _stTransient.at = 0; renderIdleStatus(true); });
  assert.match(await s.status(), /Showing your project’s saved tokens/);
  await s.shot("x-saved-values-shown");
  s.bridge.tokens = { [SECRET]: "#222222" };                     // a teammate saves
  await s.page.waitForTimeout(17000);
  assert.equal(await row(s, SECRET).inputValue(), "#222222");
  assert.doesNotMatch(await s.ui.locator("#view-tokens").innerText(), /CHANGED|UNSAVED|was #/i);
  await s.done();
}
{
  const s = await scenario("39 too large", { restore: CONNECTED, savedTokens: TWO });
  await s.page.waitForTimeout(1200);
  await row(s, "gap").fill("x".repeat(5000)); await row(s, "gap").blur();
  await s.ui.evaluate(() => { tokenSet.gap = "x".repeat(5000); });
  await save(s);
  assert.match(await s.status(), /A token value is longer than 4,096 characters\./);
  assert.equal(await s.ui.evaluate(() => tokenSet.gap.length), 5000, "edit kept");
  await s.shot("x-too-large");
  await s.done();
}
{
  const s = await scenario("40 manual setup drops the cloud key", { restore: { ...CONNECTED, "sorb.appUrl": "" } });
  await s.page.waitForTimeout(800);
  const n = s.log.length;
  await s.ui.evaluate(() => openConnectOverlay(1));
  await s.ui.locator("#obStep1 input").fill("http://localhost:7777");
  await s.ui.locator("#obStep1Next").click();
  await s.page.waitForTimeout(1500);
  const local = s.log.slice(n).filter((r) => r.url.includes("localhost"));
  assert.ok(local.length && local.every((r) => !r.auth), "no key to a bridge on this computer");
  await s.done();
}
{
  const s = await scenario("41 allowed origins line", { restore: { ...CONNECTED, "sorb.appUrl": "" } });
  await s.page.waitForTimeout(800);
  assert.match(await s.ui.locator("#noApp").innerText(), /Allowed origins in your Sorb dashboard/);
  await s.shot("x-no-app-origins");
  await s.ui.locator("#tb-nav-settings").click();
  await s.ui.locator("#advSettings > summary").click();
  assert.ok(await s.ui.locator(".hosted-only").isVisible());
  await s.done();
  const t = await scenario("41b own bridge, no line", { restore: { ...CONNECTED, "sorb.apiKey": "", "sorb.origin": "http://localhost:7777" } });
  await t.ui.locator("#tb-nav-settings").click();
  await t.ui.locator("#advSettings > summary").click();
  assert.equal(await t.ui.locator(".hosted-only").isVisible(), false);
  await t.done();
}

// ── loading the project never drops unsaved edits ──────────────
{
  const s = await scenario("43 load with unsaved edits", { restore: CONNECTED, savedTokens: TWO });
  await s.page.waitForTimeout(1200);
  const check = async () => { await s.ui.evaluate(() => maybeCloudRefreshCheck()); await s.page.waitForTimeout(500); };
  const teammate = (colour) => { s.bridge.tokens = { colour, gap: "4px" }; };
  const menuReload = async () => { await s.ui.locator("#moreBtn").click(); await s.ui.locator("#mmReloadProject").click(); await s.page.waitForTimeout(400); };
  const both = async () => [await row(s, "colour").inputValue(), await row(s, "gap").inputValue()];

  // "Load" on the nudge, another token changed by the teammate
  await row(s, "gap").fill("8px"); await row(s, "gap").blur();
  teammate("#ffff00"); await check();
  await s.ui.locator("#stCloudLoad").click(); await s.page.waitForTimeout(500);
  assert.deepEqual(await both(), ["#ffff00", "8px"]);
  // the same token changed by both: theirs is the "was" value
  await row(s, "colour").fill("#ff0000"); await row(s, "colour").blur();
  teammate("#00ff00"); await check();
  await s.ui.locator("#stCloudLoad").click(); await s.page.waitForTimeout(500);
  assert.deepEqual(await both(), ["#ff0000", "8px"]);
  assert.match(await s.ui.locator("#tkBody").innerText(), /was #00ff00/);
  await s.shot("x-load-kept-edits");
  // any other caller of the load (Check on the app address, after connecting)
  teammate("#111111");
  await s.ui.evaluate(() => document.getElementById("committed").click()); await s.page.waitForTimeout(500);
  assert.deepEqual(await both(), ["#ff0000", "8px"]);
  // the manual wizard's load step
  await s.ui.evaluate(() => openConnectOverlay(3)); await s.page.waitForTimeout(600);
  await s.ui.evaluate(() => closeConnectOverlay());
  assert.deepEqual(await both(), ["#ff0000", "8px"]);
  // automatic load: nothing replaced, only the nudge
  teammate("#222222"); await check();
  assert.deepEqual(await both(), ["#ff0000", "8px"]);
  assert.match(await s.status(), /New tokens on the project/);
  // Reload from project asks
  await menuReload();
  assert.match(await s.ui.locator("#otherText").innerText(), /You have unsaved edits/);
  await s.shot("x-reload-asks");
  await s.ui.locator("#otherKeep").click(); await s.page.waitForTimeout(500);
  assert.deepEqual(await both(), ["#ff0000", "8px"]);
  await menuReload();
  await s.ui.locator("#otherLoad").click(); await s.page.waitForTimeout(500);
  assert.deepEqual(await both(), ["#222222", "4px"], "discarded on purpose");
  // with nothing unsaved, both load as before
  teammate("#333333"); await menuReload();
  assert.ok(await s.ui.locator("#otherBar").isHidden());
  assert.equal((await both())[0], "#333333");
  await s.ui.evaluate(() => { cloudUpdateAvailable = true; renderIdleStatus(true); });
  teammate("#444444");
  await s.ui.locator("#stCloudLoad").click(); await s.page.waitForTimeout(500);
  assert.deepEqual(await both(), ["#444444", "4px"]);
  assert.doesNotMatch(await s.ui.locator("#view-tokens").innerText(), /CHANGED/);
  await s.done();
}

// ── help text names only what the bridge offers ────────────────
{
  const s = await scenario("44 help text, hosted", { restore: CONNECTED });
  const help = () => s.ui.locator("#helpBtn").getAttribute("aria-label");
  assert.doesNotMatch(await help(), /verif/i);
  assert.doesNotMatch(await s.ui.locator("label[for=apiKey]").textContent(), /read-only/);
  await s.done();
  const t = await scenario("44b help text, own bridge", { restore: { ...CONNECTED, "sorb.apiKey": "", "sorb.origin": "http://localhost:7777" } });
  await t.page.waitForTimeout(800);
  assert.match(await t.ui.locator("#helpBtn").getAttribute("aria-label"), /verify before you merge/);
  await t.done();
}

// ── a sync from Figma applies only what changed in the file ────
{
  const s = await scenario("45 sync by difference", { restore: CONNECTED, noVariables: true, savedTokens: { a: "#00ff00", b: "#000001", d: "#000002", gap: "4px" } });
  // the file has only a and gap, with a's old green
  await s.page.evaluate(() => sendToPlugin("tokens", { tokens: { a: "#00ff00", gap: "4px" }, darkTokens: {}, hasDark: false, source: "open" }));
  await s.page.waitForTimeout(1200);
  const file = (tokens, source = "auto") => sendFigma(s, tokens, source).then(() => s.page.waitForTimeout(150));
  const screen = () => s.ui.evaluate(() => Object.fromEntries(Object.keys(tokenSet).sort().map((k) => [k, tokenSet[k]])));
  const header = async () => { await s.ui.evaluate(() => { _stTransient.at = 0; renderIdleStatus(true); }); return s.status(); };

  // Ben saves yellow, it loads for Ana, Ana changes only gap in Figma
  s.bridge.tokens = { ...s.bridge.tokens, a: "#ffff00" };
  await s.ui.evaluate(() => maybeCloudRefreshCheck()); await s.page.waitForTimeout(500);
  await file({ a: "#00ff00", gap: "8px" });
  assert.deepEqual(await screen(), { a: "#ffff00", b: "#000001", d: "#000002", gap: "8px" });
  assert.doesNotMatch(await header(), /In sync/);
  await save(s);
  assert.deepEqual(saves(s).at(-1), { a: "#ffff00", b: "#000001", d: "#000002", gap: "8px" });
  // a typed edit survives a change to something else; the same name changed later in Figma wins
  await row(s, "b").fill("#111111"); await row(s, "b").blur();
  await file({ a: "#00ff00", gap: "9px" });
  assert.equal((await screen()).b, "#111111");
  await row(s, "gap").fill("20px"); await row(s, "gap").blur();
  await file({ a: "#00ff00", gap: "10px" });
  assert.equal((await screen()).gap, "10px");
  await s.shot("x-figma-change-on-top");
  // renamed, then deleted
  await file({ a: "#00ff00", space: "10px" });
  assert.deepEqual(Object.keys(await screen()), ["a", "b", "d", "space"]);
  await file({ a: "#00ff00" });
  assert.deepEqual(Object.keys(await screen()), ["a", "b", "d"]);
  // two quick changes (a variable, then what an alias or mode change resolves to)
  await sendFigma(s, { a: "#010101", new1: "1px" }, "auto");
  await file({ a: "#020202", new1: "2px" });
  assert.deepEqual(await screen(), { a: "#020202", b: "#111111", d: "#000002", new1: "2px" });
  // while the bar is showing
  s.bridge.tokens = { ...s.bridge.tokens, d: "#999999" };
  await save(s);
  assert.ok(await s.ui.locator("#otherBar").isVisible());
  await file({ a: "#030303", new1: "2px" });
  await s.ui.locator("#otherKeep").click(); await s.page.waitForTimeout(500);
  assert.equal((await screen()).a, "#030303"); assert.equal((await screen()).d, "#999999");
  // "Sync from Figma now": every file value, project-only tokens kept
  await row(s, "a").fill("#abcabc"); await row(s, "a").blur();
  await file({ a: "#030303", new1: "2px" }, "manual");
  assert.deepEqual(await screen(), { a: "#030303", b: "#111111", d: "#999999", new1: "2px" });
  // "In sync with Figma" only when the screen is the file
  assert.doesNotMatch(await header(), /In sync/);
  await file({ a: "#030303", b: "#111111", d: "#999999", new1: "2px" }, "manual");
  assert.match(await header(), /In sync with Figma/);
  await s.done();
}
{
  // the first report after opening changes nothing when the project is on screen
  const s = await scenario("46 first report", { restore: CONNECTED, savedTokens: { [SECRET]: "#f26722" } });
  await s.page.waitForTimeout(1200);
  await sendFigma(s, { [SECRET]: "#abcdef" }, "auto");
  await s.page.waitForTimeout(200);
  assert.equal(await row(s, SECRET).inputValue(), "#f26722");
  await s.done();
}

// ── work on tokens with no app yet ─────────────────────────────
{
  const s = await scenario("47 no app", { restore: { ...CONNECTED, "sorb.appUrl": "" }, savedTokens: { colour: "#0000ff" } });
  await s.page.waitForTimeout(1200);
  await s.shot("x-no-app-skip-link");
  await tabThrough(s, "connect an app, with the link");
  await s.ui.locator("#noAppSkip").click();
  await s.page.waitForTimeout(400);
  assert.equal(await s.ui.locator("#noApp").isVisible(), false);
  assert.ok(await s.ui.getByLabel("colour value", { exact: true }).isVisible());
  await s.shot("x-tokens-without-app");
  await s.ui.getByLabel("colour value", { exact: true }).fill("#ff0000");
  await s.ui.evaluate(() => document.getElementById("preview").click());
  await s.page.waitForTimeout(400);
  assert.match(await s.status(), /Add your app address in Settings/);
  const data = await s.page.evaluate(() => outbound.filter((m) => m.type === "sorb-persist").at(-1).data);
  await s.done();
  const t = await scenario("47b reopened", { restore: data, savedTokens: { colour: "#0000ff" } });
  await t.page.waitForTimeout(1200);
  assert.equal(await t.ui.locator("#noApp").isVisible(), false, "the choice is remembered");
  await t.done();
}

await browser.close();
writeFileSync(join(OUT, "request-log.json"), JSON.stringify(summary, null, 1));
writeFileSync(join(OUT, "tab-order.txt"), Object.entries(tabReport).map(([k, v]) => `## ${k}\n` + v.map((x, i) => `${i + 1}. ${x}`).join("\n")).join("\n\n") + "\n");
console.log("all browser checks passed");
for (const [k, v] of Object.entries(summary)) console.log(`${k}: ${v.length} requests`);
