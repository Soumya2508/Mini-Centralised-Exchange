/**
 * Application verification.
 *
 * Drives the REAL terminal in a REAL browser against a REAL exchange, and
 * records what it finds. Every screenshot it writes is a capture of the
 * running application; none is composed, edited, or mocked up.
 *
 * Usage: node deploy/verify-app.mjs <normalUrl> <faultyUrl> <outDir>
 */
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { launch, openPage, setInput, clickText, clickSelector } from "./cdp.mjs";

const NORMAL = process.argv[2] ?? "http://127.0.0.1:8081";
const FAULTY = process.argv[3] ?? "http://127.0.0.1:8091";
const OUT = process.argv[4] ?? "docs/screenshots";
const DESKTOP = { width: 1680, height: 1040 };
const NARROW = { width: 420, height: 900, mobile: true };

fs.mkdirSync(OUT, { recursive: true });
const results = [];
const check = (n, name, pass, detail) => {
  results.push({ n, name, pass, detail });
  process.stdout.write(`  ${pass ? "PASS" : "FAIL"}  ${String(n).padStart(2)}. ${name}\n`);
  if (!pass) process.stdout.write(`        ${detail}\n`);
};

const FAULTY_PORT = Number(new URL(FAULTY).port) === 8091 ? 8090 : Number(process.env["FAULTY_API"] ?? 8090);
const FAULTY_WAL = `/tmp/faulty-wal-${String(Date.now())}`;

let faultyServer = null;
const { child, port } = await launch();
try {
  // ── 1-9: the normal application ──
  const page = await openPage(port, NORMAL, DESKTOP);
  await page.waitFor(`document.querySelector("h1")?.textContent.includes("/")`, 25_000,
    "the market header");

  // Wait for the FIRST refresh to land. The header renders as soon as the
  // market loads, but the projected panels have nothing until the initial
  // fetch completes, so checking badges before then measures load order
  // rather than the application.
  await page.waitFor(
    `document.querySelector(".refresh .muted")?.textContent.includes("Last fetched")`,
    25_000, "the first refresh");

  const market = await page.eval(`document.querySelector("h1").textContent`);
  check(1, "the market loads from the API", market.includes("BTC/USDT"), `got "${market}"`);

  const tick = await page.eval(`document.querySelector(".top .muted").textContent`);
  check(2, "tick, lot and decimals are shown",
    tick.includes("tick") && tick.includes("lot") && tick.includes("decimals"), tick);

  const auth = await page.eval(
    `[...document.querySelectorAll(".badge-authoritative")].length`);
  const proj = await page.eval(`[...document.querySelectorAll(".badge-projected")].length`);
  check(3, "authoritative and projected data are visibly distinguished",
    auth >= 1 && proj >= 1, `authoritative badges ${auth}, projected badges ${proj}`);

  const asOf = await page.eval(
    `document.querySelector(".badge-projected").textContent.trim()`);
  check(4, "projected panels state the decision they reflect",
    /decision\s+\d+/.test(asOf), asOf);

  const balances = await page.eval(
    `[...document.querySelectorAll("table")].map(t => t.textContent).join(" ")`);
  check(5, "balances render as exact decimal strings",
    /\d+\.\d{6}/.test(balances) && !balances.includes("e+") && !balances.includes("NaN"),
    "no exponent or NaN in any rendered figure");

  // Per-tab account selection: a SECOND page must keep its own selection.
  await page.eval(`(() => {
    const s = document.querySelector("#account");
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype, "value").set;
    setter.call(s, "bob");
    s.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await page.waitFor(`document.querySelector("#account").value === "bob"`, 10_000, "bob selected");
  const second = await openPage(port, NORMAL, DESKTOP);
  await second.waitFor(`document.querySelector("#account")`, 25_000, "the second tab");
  const secondAccount = await second.eval(`document.querySelector("#account").value`);
  const firstAccount = await page.eval(`document.querySelector("#account").value`);
  check(6, "account selection is independent per tab",
    firstAccount === "bob" && secondAccount !== "bob",
    `tab one "${firstAccount}", tab two "${secondAccount}"`);
  await second.close();
  await page.eval(`(() => {
    const s = document.querySelector("#account");
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype, "value").set;
    setter.call(s, "alice");
    s.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await page.waitFor(`document.querySelector("#account").value === "alice"`, 10_000, "alice");

  // Client-side validation, mirroring the engine's rules.
  await page.eval(setInput("#price", "68000.005"));
  await page.eval(setInput("#quantity", "0.05000000"));
  await page.waitFor(`document.querySelector(".problem")`, 10_000, "a tick-size complaint");
  const tickProblem = await page.eval(`document.querySelector(".problem").textContent`);
  check(7, "a misaligned price is refused before submission",
    /tick size/i.test(tickProblem), tickProblem);
  const disabled = await page.eval(
    `document.querySelector("button.primary[type=submit]").disabled`);
  check(8, "and submission is blocked while it is invalid", disabled === true,
    `submit disabled: ${disabled}`);

  await page.eval(setInput("#price", "999999.00"));
  await page.eval(setInput("#quantity", "99.00000000"));
  await page.waitFor(`document.querySelector(".problem")`, 10_000, "an affordability complaint");
  const funds = await page.eval(`document.querySelector(".problem").textContent`);
  check(9, "an unaffordable order is explained in terms of reserved funds",
    /available/i.test(funds) && /reserves funds before matching/i.test(funds), funds);

  // ── 10-12: a real placement through the UI ──
  await page.eval(setInput("#price", "67500.00"));
  await page.eval(setInput("#quantity", "0.01000000"));
  await page.waitFor(`!document.querySelector("button.primary[type=submit]").disabled`,
    10_000, "a valid order");
  // By selector, not by text: the side toggle ALSO reads "Buy BTC", and
  // clicking that instead of submitting is why this first ran forever waiting
  // for an acknowledgement that was never going to come.
  await page.eval(clickSelector("button.primary[type=submit]"));
  await page.waitFor(`document.querySelector(".banner-ok")`, 25_000, "an acknowledgement");
  const ack = await page.eval(`document.querySelector(".banner-ok").textContent`);
  check(10, "an accepted order is acknowledged as durably recorded",
    /durably recorded/i.test(ack), ack.slice(0, 90));
  check(11, "the acknowledgement names the decision to refresh past",
    /decision\s*\d+/i.test(ack), ack.match(/decision\s*\d+/i)?.[0] ?? "no watermark shown");

  const stale = await page.eval(
    `document.querySelector(".badge-stale") !== null
      || document.querySelector(".stale-note") !== null`);
  check(12, "projected panels are marked stale until refreshed", stale === true,
    stale ? "a stale badge or note is shown" : "no staleness was indicated after a mutation");
  await page.shot(`${OUT}/after-placement.png`);

  await page.eval(clickText("button", "Refresh"));
  await page.waitFor(`document.querySelector(".badge-stale") === null
    && document.querySelector(".stale-note") === null`, 25_000, "freshness after refresh");
  check(13, "refreshing clears the staleness", true, "no stale badge remains after Refresh");

  // ── 14: cancellation ──
  // By IDENTITY, not by count. Counting Cancel buttons was wrong: item 10
  // placed an order, so a successful cancellation still left the same number
  // of rows and the check reported a failure that had not happened.
  const openIds = () => page.eval(`(() => {
    const rows = [...document.querySelectorAll("table tr")]
      .filter(r => [...r.querySelectorAll("button")].some(b => b.textContent.trim() === "Cancel"));
    return rows.map(r => Number(r.querySelector("td")?.textContent.trim()));
  })()`);
  const idsBefore = await openIds();
  if (idsBefore.length > 0) {
    const target = idsBefore[0];
    await page.eval(`(() => {
      const row = [...document.querySelectorAll("table tr")]
        .find(r => Number(r.querySelector("td")?.textContent.trim()) === ${target});
      const button = [...row.querySelectorAll("button")]
        .find(b => b.textContent.trim() === "Cancel");
      button.click();
      return true;
    })()`);
    await page.waitFor(`document.querySelector(".banner-ok")`, 25_000, "a cancellation");
    await page.eval(clickText("button", "Refresh"));
    await new Promise((r) => setTimeout(r, 2500));
    const idsAfter = await openIds();
    check(14, "an open order can be cancelled from the terminal",
      !idsAfter.includes(target),
      `order ${target} was open ${JSON.stringify(idsBefore)}; now open ${JSON.stringify(idsAfter)}`);
  } else {
    check(14, "an open order can be cancelled from the terminal", false, "no open order to cancel");
  }

  await page.shot(`${OUT}/desktop.png`);

  // ── 15: narrow viewport ──
  const narrow = await openPage(port, NORMAL, NARROW);
  await narrow.waitFor(`document.querySelector("h1")`, 25_000, "the narrow page");
  await new Promise((r) => setTimeout(r, 2500));
  const overflow = await narrow.eval(
    `document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  check(15, "the layout fits a narrow viewport without horizontal overflow",
    overflow <= 1, `page overflows by ${overflow}px at ${NARROW.width}px wide`);
  await narrow.shot(`${OUT}/narrow.png`);
  await narrow.close();
  await page.close();

  // ── 17-19: account-switching safety (Review 20.1.2) ──
  const safety = await openPage(port, NORMAL, DESKTOP);
  await safety.waitFor(`document.querySelector("#account")`, 25_000, "the terminal");
  await safety.waitFor(`document.querySelector(".badge-authoritative")`, 25_000, "balances");

  const pick = (who) => `(() => {
    const s = document.querySelector("#account");
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype, "value").set;
    setter.call(s, ${JSON.stringify(who)});
    s.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`;

  // Delay only this account's balance read, so its response is guaranteed to
  // arrive AFTER the selection has moved on. Without the generation guard
  // those figures land and render under the new account's name.
  await safety.eval(`(() => {
    window.__realFetch = window.fetch;
    window.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input.url);
      const user = (init?.headers ?? {})["x-demo-user"];
      if (url.includes("/api/balances") && user === "carol") {
        return new Promise((resolve) => {
          setTimeout(() => { resolve(window.__realFetch(input, init)); }, 4000);
        });
      }
      return window.__realFetch(input, init);
    };
    return true;
  })()`);

  await safety.eval(pick("carol"));
  await new Promise((r) => setTimeout(r, 400));
  await safety.eval(pick("bob"));
  // Long enough for carol's delayed response to have arrived.
  await new Promise((r) => setTimeout(r, 6000));

  const shown = await safety.eval(`document.querySelector("#account").value`);
  const assets = await safety.eval(`(() => {
    const panel = [...document.querySelectorAll(".panel")]
      .find(p => p.querySelector("h2")?.textContent.includes("Balances"));
    return panel === undefined ? "" : panel.textContent.replace(/[\s,]+/g, " ");
  })()`);
  // Discriminate by the ACTUAL figures, read from the API in this run. Both
  // accounts hold rows in both assets - bob's USDT row is simply zero - so
  // testing for the presence of an asset name proved nothing. (It passed for
  // the wrong reason until this was checked against the real balances.)
  const [bobBtc, carolBtc] = await Promise.all(["bob", "carol"].map(async (who) => {
    const answer = await fetch(`${NORMAL}/api/balances`, { headers: { "x-demo-user": who } });
    const body = await answer.json();
    return body.balances.find((b) => b.asset === "BTC").available;
  }));
  check(17, "a stale account response cannot overwrite a newer selection",
    shown === "bob" && assets.includes(bobBtc) && !assets.includes(carolBtc),
    `showing "${shown}"; panel has bob's ${bobBtc}: ${assets.includes(bobBtc)}, `
    + `carol's ${carolBtc}: ${assets.includes(carolBtc)}`);

  await safety.eval(`(() => { window.fetch = window.__realFetch; return true; })()`);
  await safety.eval(clickText("button", "Refresh"));
  await new Promise((r) => setTimeout(r, 2500));

  // While a mutation is unresolved the identity must not change.
  await safety.eval(pick("alice"));
  await new Promise((r) => setTimeout(r, 2500));
  await safety.eval(setInput("#price", "60000.00"));
  await safety.eval(setInput("#quantity", "0.00100000"));
  await safety.waitFor(`!document.querySelector("button.primary[type=submit]").disabled`,
    10_000, "a valid order");
  await safety.eval(`(() => {
    // Hold the mutation open so the disabled state can be observed.
    window.__realFetch2 = window.fetch;
    window.fetch = (input, init) => {
      if (String(typeof input === "string" ? input : input.url).includes("/api/orders")
        && init?.method === "POST") {
        return new Promise((resolve) => {
          setTimeout(() => { resolve(window.__realFetch2(input, init)); }, 3000);
        });
      }
      return window.__realFetch2(input, init);
    };
    return true;
  })()`);
  await safety.eval(clickSelector("button.primary[type=submit]"));
  await new Promise((r) => setTimeout(r, 600));
  const locked = await safety.eval(`document.querySelector("#account").disabled`);
  check(18, "the account cannot be changed while a mutation is unresolved",
    locked === true, `account selector disabled: ${locked}`);
  await safety.waitFor(`document.querySelector(".banner-ok")`, 25_000, "the acknowledgement");
  await safety.eval(`(() => { window.fetch = window.__realFetch2; return true; })()`);

  // The mutation was submitted as alice and must be attributed to alice.
  const after = await safety.eval(`document.querySelector("#account").value`);
  check(19, "a resolved mutation is attributed to the account that submitted it",
    after === "alice", `submitted as alice, now showing "${after}"`);
  await safety.close();

  // ── 16: the uncertain outcome, against a genuinely faulty server ──
  //
  // Started fresh HERE. The first order against it poisons the writer by
  // design, so a server left over from a previous run would refuse everything
  // with ENGINE_POISONED and never produce the uncertain outcome this item is
  // about.
  faultyServer = spawn(process.execPath,
    ["deploy/verify-faulty.mjs", FAULTY_WAL, String(FAULTY_PORT)],
    { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error("the faulty server did not start")); }, 30_000);
    faultyServer.stdout.on("data", (chunk) => {
      if (String(chunk).includes("armed")) { clearTimeout(timer); resolve(); }
    });
    faultyServer.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the faulty server exited with code ${String(code)}`));
    });
  });

  const faulty = await openPage(port, FAULTY, DESKTOP);
  await faulty.waitFor(`document.querySelector("#price")`, 25_000, "the faulty terminal");
  await faulty.eval(setInput("#price", "68000.00"));
  await faulty.eval(setInput("#quantity", "0.05000000"));
  await faulty.waitFor(`!document.querySelector("button.primary[type=submit]").disabled`,
    10_000, "a valid order");
  await faulty.eval(clickSelector("button.primary[type=submit]"));
  await faulty.waitFor(`document.querySelector(".banner-uncertain")`, 25_000,
    "an uncertain outcome");
  const uncertain = await faulty.eval(`document.querySelector(".banner-uncertain").textContent`);
  const retry = await faulty.eval(
    `[...document.querySelectorAll(".banner-uncertain button")]
       .some(b => /same idempotency key/i.test(b.textContent))`);
  check(16, "an uncertain outcome is shown as neither success nor failure, with a keyed retry",
    /not a failure and not a success/i.test(uncertain) && retry === true,
    retry ? "a same-key retry is offered" : "no same-key retry was offered");
  await faulty.shot(`${OUT}/uncertain.png`);
  await faulty.close();
} finally {
  child.kill("SIGKILL");
  if (faultyServer !== null) faultyServer.kill("SIGKILL");
  fs.rmSync(FAULTY_WAL, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`\n${failed.length === 0 ? "PASS" : "FAIL"}: `
  + `${results.length - failed.length}/${results.length} verification items\n`);
fs.writeFileSync(`${OUT}/verification.json`,
  JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
if (failed.length > 0) process.exitCode = 1;
