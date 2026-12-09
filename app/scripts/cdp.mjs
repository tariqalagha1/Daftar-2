// Minimal Chrome DevTools Protocol client for driving the packaged Daftar 2
// window. Node 22+ ships a global WebSocket, so no dependency is needed.
//
//   node scripts/cdp.mjs <port> eval "<js expression>"
//   node scripts/cdp.mjs <port> shot <outfile.png>
//   node scripts/cdp.mjs <port> key <text>      type text into the focused element
//
// The expression is evaluated in the page's main world with awaitPromise, so an
// async arrow function works too: "(() => document.title)()".

import { writeFileSync } from 'node:fs';

const [port, cmd, arg] = process.argv.slice(2);
if (!port) { console.error('usage: cdp.mjs <port> eval|shot|key <arg>'); process.exit(2); }

async function targets() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  return res.json();
}

const list = await targets();
const page = list.find((t) => t.type === 'page');
if (!page) { console.error('no page target', JSON.stringify(list)); process.exit(3); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
});

function send(method, params = {}) {
  const mid = ++id;
  return new Promise((resolve, reject) => {
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}

await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});

if (cmd === 'eval') {
  const r = await send('Runtime.evaluate', {
    expression: arg,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    console.error('EXCEPTION', JSON.stringify(r.exceptionDetails, null, 2));
    process.exit(1);
  }
  const v = r.result?.value;
  console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
} else if (cmd === 'shot') {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(arg, Buffer.from(r.data, 'base64'));
  console.log(`shot ${arg}`);
} else if (cmd === 'key') {
  for (const ch of arg) {
    await send('Input.insertText', { text: ch });
  }
  console.log(`typed ${arg.length} chars`);
} else {
  console.error('unknown command', cmd);
  process.exit(2);
}

ws.close();
