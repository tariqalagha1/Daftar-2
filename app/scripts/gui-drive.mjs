// Drive the packaged Electron window over CDP (no focus stealing).
// Usage: node scripts/gui-drive.mjs <steps.json> [--port 9333]
// Steps (array): {"eval":"expr"} | {"shot":"/abs/path.png"} | {"sleep":ms}
// Every eval's value is printed as JSON line prefixed with its index.
import { readFileSync, writeFileSync } from 'node:fs';

const port = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : 9333);
const steps = JSON.parse(readFileSync(process.argv[2], 'utf8'));

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === 'page');
if (!page) throw new Error('no page target');

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });

const send = (method, params = {}) => new Promise((res) => {
  const mid = ++id;
  pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});

await send('Page.enable');
await send('Runtime.enable');
const pageErrors = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    pageErrors.push(d.exception?.description || d.text || 'exception');
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    pageErrors.push('console.error: ' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
  }
});
let fails = 0;
for (const [i, step] of steps.entries()) {
  if (step.eval !== undefined) {
    const r = await send('Runtime.evaluate', { expression: step.eval, awaitPromise: true, returnByValue: true });
    const ex = r.result?.exceptionDetails;
    const value = ex ? { error: ex.description || ex.exception?.description || ex.text } : r.result?.result?.value;
    console.log(`#${i} eval ${JSON.stringify(value)?.slice(0, 4000)}`);
  } else if (step.shot) {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(step.shot, Buffer.from(r.result.data, 'base64'));
    console.log(`#${i} shot ${step.shot}`);
  } else if (step.sleep) {
    await new Promise((r) => setTimeout(r, step.sleep));
    console.log(`#${i} slept ${step.sleep}`);
  } else { console.log(`#${i} unknown step`); fails++; }
}
if (pageErrors.length) {
  console.log(`--- page errors (${pageErrors.length}) ---`);
  for (const e of pageErrors.slice(-8)) console.log('  ' + String(e).split('\n').slice(0, 4).join(' | '));
}
ws.close();
process.exit(fails ? 1 : 0);
