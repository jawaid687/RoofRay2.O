// Headless browser check over the Chrome DevTools protocol (no extra deps; Node ≥ 22 for WebSocket).
//   node web/scripts/browser-check.mjs <url> <out-prefix> [steps.json]
// steps: [{"wait": ms} | {"eval": "js expression"} | {"shot": "name"}]. Prints console errors/exceptions,
// eval results; screenshots to <out-prefix>-<name>.png. In dev the store is `__roofray`, the map `__roofrayMap`.
// Needs google-chrome on PATH; WebGL via SwiftShader.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const [url, out, stepsFile] = process.argv.slice(2);
const steps = stepsFile
  ? JSON.parse(readFileSync(stepsFile, "utf8"))
  : [{ wait: 8000 }, { shot: "page" }];
const port = 9333;
const chrome = spawn(
  "google-chrome",
  [
    "--headless=new",
    "--no-first-run",
    `--user-data-dir=${out}-prof`,
    "--enable-unsafe-swiftshader",
    "--use-angle=swiftshader",
    "--window-size=1400,900",
    `--remote-debugging-port=${port}`,
    "about:blank",
  ],
  { stdio: "ignore" }
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let targets;
for (let i = 0; i < 50; i++) {
  try {
    targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    if (targets.length) break;
  } catch {}
  await sleep(200);
}
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id).resolve(msg);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === "Runtime.consoleAPICalled") {
    const a = msg.params.args
      .map((x) => x.value ?? x.description ?? x.type)
      .join(" ");
    if (!/\[vite\]|DevTools/.test(a))
      console.log(`[console.${msg.params.type}]`, a.slice(0, 600));
  } else if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    console.log(
      "[exception]",
      d.exception?.description?.slice(0, 1200) ?? d.text
    );
  } else if (msg.method === "Log.entryAdded") {
    console.log(
      `[log.${msg.params.entry.level}]`,
      msg.params.entry.text.slice(0, 300),
      msg.params.entry.url ?? ""
    );
  }
};
// A dead Chrome or socket must fail the run, not hang it (LESSONS: promise wrapper without a failure path).
const CALL_TIMEOUT_MS = 60000;
const failAll = (why) => {
  for (const p of pending.values()) p.reject(new Error(why));
  pending.clear();
};
ws.onclose = () => failAll("devtools socket closed");
ws.onerror = () => failAll("devtools socket error");
chrome.on("exit", (code) => failAll(`chrome exited (${code})`));
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const i = ++id;
    const timer = setTimeout(() => {
      pending.delete(i);
      reject(new Error(`${method}: no reply in ${CALL_TIMEOUT_MS} ms`));
    }, CALL_TIMEOUT_MS);
    const done = (f) => (v) => {
      clearTimeout(timer);
      f(v);
    };
    pending.set(i, { resolve: done(resolve), reject: done(reject) });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
process.on("unhandledRejection", (e) => {
  console.error("[browser-check failed]", e.message);
  chrome.kill();
  process.exit(1);
});
await send("Runtime.enable");
await send("Log.enable");
await send("Page.enable");
await send("Page.navigate", { url });
for (const s of steps) {
  if (s.wait) await sleep(s.wait);
  if (s.eval) {
    const r = await send("Runtime.evaluate", {
      expression: s.eval,
      awaitPromise: true,
      returnByValue: true,
    });
    console.log(
      "[eval]",
      s.eval.slice(0, 80),
      "=>",
      JSON.stringify(
        r.result?.result?.value ??
          r.result?.exceptionDetails?.exception?.description ??
          r.result
      ).slice(0, 1500)
    );
  }
  if (s.shot) {
    const r = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(`${out}-${s.shot}.png`, Buffer.from(r.result.data, "base64"));
    console.log("[shot]", `${out}-${s.shot}.png`);
  }
}
ws.onclose = ws.onerror = null;
chrome.removeAllListeners("exit");
ws.close();
chrome.kill();
process.exit(0);
