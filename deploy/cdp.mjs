/**
 * A minimal Chrome DevTools Protocol driver.
 *
 * Used so the verification exercises the REAL application in a REAL browser:
 * it types into the actual form, clicks the actual button, and photographs
 * whatever the application then renders. Nothing is stubbed, and no screenshot
 * is composed by hand.
 *
 * Node 22 has WebSocket built in, so this needs no dependencies.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";

export async function launch(port = 9222, profile = "/tmp/cdp-profile") {
  fs.rmSync(profile, { recursive: true, force: true });
  const child = spawn("google-chrome", [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
    "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore"] });

  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) break;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { child, port };
}

export async function openPage(port, url, viewport) {
  const made = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent("about:blank")}`,
    { method: "PUT" });
  const target = await made.json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  let id = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (waiter !== undefined) {
      pending.delete(message.id);
      if (message.error !== undefined) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const next = ++id;
    pending.set(next, { resolve, reject });
    socket.send(JSON.stringify({ id: next, method, params }));
  });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width, height: viewport.height,
    deviceScaleFactor: 1, mobile: viewport.mobile === true,
  });
  await send("Page.navigate", { url });

  const page = {
    send,
    close: () => { socket.close(); return fetch(`http://127.0.0.1:${port}/json/close/${target.id}`); },
    async eval(expression) {
      const result = await send("Runtime.evaluate", {
        expression, awaitPromise: true, returnByValue: true,
      });
      if (result.exceptionDetails !== undefined) {
        throw new Error(result.exceptionDetails.exception?.description
          ?? JSON.stringify(result.exceptionDetails));
      }
      return result.result.value;
    },
    async waitFor(expression, timeoutMs = 20_000, label = expression) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        try {
          if (await page.eval(`!!(${expression})`)) return;
        } catch { /* page may still be loading */ }
        if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
        await new Promise((r) => setTimeout(r, 150));
      }
    },
    async shot(file, fullPage = true) {
      const params = fullPage ? { captureBeyondViewport: true } : {};
      const { data } = await send("Page.captureScreenshot", { format: "png", ...params });
      fs.writeFileSync(file, Buffer.from(data, "base64"));
      return file;
    },
  };
  return page;
}

/** Set a React-controlled input's value so React itself sees the change. */
export const setInput = (selector, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (el === null) throw new Error("no element " + ${JSON.stringify(selector)});
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype, "value").set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
})()`;

export const clickText = (tag, text) => `(() => {
  const el = [...document.querySelectorAll(${JSON.stringify(tag)})]
    .find((e) => e.textContent.trim().includes(${JSON.stringify(text)}) && !e.disabled);
  if (el === undefined) throw new Error("no enabled " + ${JSON.stringify(tag)} + " with text " + ${JSON.stringify(text)});
  el.click();
  return true;
})()`;

/** Click by CSS selector, for buttons whose text is not unique. */
export const clickSelector = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (el === null) throw new Error("no element " + ${JSON.stringify(selector)});
  if (el.disabled) throw new Error("disabled: " + ${JSON.stringify(selector)});
  el.click();
  return true;
})()`;
