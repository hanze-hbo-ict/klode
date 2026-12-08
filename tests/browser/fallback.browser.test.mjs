import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { withBrowser } from '../support/browser-test.mjs';

// Runtime fallbacks for windows without cross-origin isolation (#56). This
// server sends dist/ without COOP/COEP, like an environment that strips them.
// Chromium cannot switch JSPI off, so the compatibility-mode page removes
// WebAssembly.Suspending before the app starts.
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.zip': 'application/zip', '.txt': 'text/plain' };
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join('dist', path.endsWith('/') ? `${path}index.html` : path);
  try {
    const body = await readFile(file);
    res.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
    res.end(body);
  } catch {
    res.statusCode = 404; res.end();
  }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const passed = [];
// Fail instead of hanging if a page stays blocked.
const watchdog = setTimeout(() => {
  console.error('Fallback browser test timed out after:', passed.at(-1) ?? 'start');
  process.exit(1);
}, 300000);
watchdog.unref();

async function open(browser, { jspi, prepare }) {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  if (!jspi) await context.addInitScript(() => { delete WebAssembly.Suspending; });
  await prepare?.(context);
  context.setDefaultTimeout(60000);
  const page = await context.newPage();
  const errors = [], dialogs = [], replies = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('dialog', async (dialog) => {
    dialogs.push({ type: dialog.type(), message: dialog.message() });
    const reply = replies.shift();
    // Answer like a person: the app treats an instant reply as a blocked dialog.
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Never leave a dialog open: it would block the page. The test checks it.
    if (reply === undefined) errors.push(`Unexpected ${dialog.type()} dialog: ${dialog.message()}`);
    if (reply === null || reply === undefined) await dialog.dismiss(); else await dialog.accept(reply);
  });
  const state = (value) => page.waitForFunction((v) => document.querySelector('#status').dataset.state === v, value, { timeout: 30000 });
  async function source() {
    await page.locator('.cm-content').focus(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('ControlOrMeta+c');
    return page.evaluate(() => navigator.clipboard.readText());
  }
  async function run(code) {
    await page.locator('.cm-content').focus(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.insertText(code);
    await page.locator('#run').click();
  }
  const output = () => page.locator('#output').textContent();
  const error = () => page.locator('#error').textContent();
  await page.goto(origin); await state('ready');
  assert.equal(await page.evaluate(() => crossOriginIsolated), false);
  return { context, page, errors, dialogs, replies, state, source, run, output, error };
}

await withBrowser(async ({ browser }) => {
  // JSPI: the worker suspends Python, so the console behaves as when isolated.
  {
    const { context, page, errors, dialogs, state, source, run, output, error } = await open(browser, { jspi: true });
    const answer = async (text) => { await state('waiting-for-input'); await page.locator('#answer').fill(text); await page.locator('#answer').press('Enter'); };
    assert.equal(await page.evaluate(() => document.body.dataset.runtimeMode), 'jspi');
    assert.equal(await page.locator('#mode-note').isVisible(), false);
    await run('print(2 + 3)'); await state('ready'); assert.equal(await output(), '5\n');
    await run('naam = input("Jouw naam? ")\nprint("Hello", naam)'); await answer('Misja'); await state('ready');
    assert.equal(await output(), 'Jouw naam? Misja\nHello Misja\n');
    await run('first=input("First: ")\nsecond=input("Second: ")\nprint(repr(first), repr(second))');
    await answer(''); await answer('你好 🙂 café'); await state('ready');
    assert.equal(await output(), "First: \nSecond: 你好 🙂 café\n'' '你好 🙂 café'\n");
    await run('print("Prompt", end="")\nx=input()\nprint(len(x))'); await state('waiting-for-input');
    await answer('🙂'.repeat(16385)); assert.match(await error(), /65536/); assert.equal(await output(), 'Prompt');
    await answer('ok'); await state('ready'); assert.equal(await output(), 'Promptok\n2\n');
    passed.push('jspi: console input, ordered empty/Unicode answers, oversize retry'); console.error("ok:", passed.at(-1));
    for (const code of ['input("Wait: ")', 'while True:\n    pass', 'while True:\n    print("x")']) {
      await run(code); await state(code.startsWith('input') ? 'waiting-for-input' : 'running');
      if (code.includes('print')) await page.waitForTimeout(500);
      await page.getByRole('button', { name: 'Stop', exact: true }).click({ timeout: 5000 }); await state('ready');
      assert.equal(await source(), code);
      await run('print(5)'); await state('ready'); assert.equal(await output(), '5\n');
    }
    passed.push('jspi: Stop during input wait, loop and output flood; rerun preserves source'); console.error("ok:", passed.at(-1));
    await run('for i in range(10000):\n    print(i)'); await state('ready');
    assert.equal(await output(), Array.from({ length: 10000 }, (_, i) => `${i}\n`).join(''));
    await run('1 / 0'); await state('ready'); assert.match(await error(), /ZeroDivisionError/);
    passed.push('jspi: lossless output and Python errors'); console.error("ok:", passed.at(-1));
    assert.deepEqual(errors, []); assert.deepEqual(dialogs, []);
    await context.close();
  }
  // Neither isolation nor JSPI: Python runs on the page and asks with dialogs.
  {
    const { context, page, errors, dialogs, replies, state, source, run, output, error } = await open(browser, { jspi: false });
    assert.equal(await page.evaluate(() => document.body.dataset.runtimeMode), 'prompt');
    assert.equal(await page.locator('#mode-note').isVisible(), true);
    await run('print(2 + 3)'); await state('ready'); assert.equal(await output(), '5\n');
    replies.push('Misja');
    await run('naam = input("Jouw naam? ")\nprint("Hello", naam)'); await state('ready');
    assert.equal(await output(), 'Jouw naam? Misja\nHello Misja\n');
    assert.deepEqual(dialogs.at(-1), { type: 'prompt', message: 'Jouw naam? ' });
    replies.push('', '你好 🙂 café');
    await run('print("Two questions")\nfirst=input("First: ")\nsecond=input("Second: ")\nprint(repr(first), repr(second))'); await state('ready');
    assert.equal(await output(), "Two questions\nFirst: \nSecond: 你好 🙂 café\n'' '你好 🙂 café'\n");
    assert.equal(dialogs.at(-1).message, 'Two questions\nFirst: \nSecond: ');
    passed.push('prompt: input() through a dialog showing recent output, echoed in the transcript'); console.error("ok:", passed.at(-1));
    replies.push(null);
    await run('x = input("Cancel me: ")\nprint("not reached")'); await state('ready');
    assert.equal(await output(), 'Cancel me: '); assert.equal(await page.locator('#error').isVisible(), false, await error());
    replies.push(null);
    await run('while True:\n    try:\n        x = int(input("Getal: "))\n        break\n    except:\n        print("Ongeldig")\nprint("not reached")'); await state('ready');
    assert.equal(await output(), 'Getal: '); assert.equal(await page.locator('#error').isVisible(), false);
    assert.equal(dialogs.filter((d) => d.message.endsWith('Getal: ')).length, 1, 'no new dialog after Cancel');
    passed.push('prompt: Cancel stops the program without an error, also when it catches the end of input'); console.error("ok:", passed.at(-1));
    for (const code of ['while True:\n    pass', 'while True:\n    print("x")']) {
      replies.push(null, ''); // decline the first stop question, accept the second
      const started = Date.now();
      await run(code); await state('ready');
      assert.ok(Date.now() - started >= 9000, 'asks after 5 s and again after declining');
      assert.equal(dialogs.at(-1).type, 'confirm'); assert.match(dialogs.at(-1).message, /Stop the program\?/);
      assert.equal(await page.locator('#error').isVisible(), false);
      assert.equal(await source(), code);
      await run('print(5)'); await state('ready'); assert.equal(await output(), '5\n');
    }
    replies.push('');
    await run('while True:\n    try:\n        sum(range(1000))\n    except:\n        pass'); await state('ready');
    assert.equal(await page.locator('#error').isVisible(), false);
    passed.push('prompt: endless loop and output flood offer Stop, also when the loop catches the interrupt; rerun preserves source'); console.error("ok:", passed.at(-1));
    await run('1 / 0'); await state('ready'); assert.match(await error(), /ZeroDivisionError/);
    await run('import sys\nprint("out", end="")\nprint("err", end="", file=sys.stderr)'); await state('ready');
    assert.equal(await output(), 'outerr');
    passed.push('prompt: Python errors and flushed unterminated output'); console.error("ok:", passed.at(-1));
    assert.deepEqual(errors, []); assert.deepEqual(replies, []);
    await context.close();
  }
  // Windows that block dialogs (Electron does not implement prompt()).
  {
    const { context, errors, dialogs, state, run, output, error } = await open(browser, {
      jspi: false,
      prepare: (context) => context.addInitScript(() => { window.prompt = () => null; window.confirm = () => false; }),
    });
    await run('print("before")\nname = input("Name: ")\nprint("not reached")'); await state('ready');
    assert.equal(await output(), 'before\nName: '); assert.match(await error(), /blocks dialogs/);
    const started = Date.now();
    await run('while True:\n    pass'); await state('ready');
    assert.ok(Date.now() - started < 9000); assert.match(await error(), /stopped after running for 5 seconds/);
    await run('print(5)'); await state('ready'); assert.equal(await output(), '5\n');
    assert.deepEqual(errors, []); assert.deepEqual(dialogs, []);
    passed.push('blocked dialogs: input() and the stop question fail visibly; endless loops still end'); console.error("ok:", passed.at(-1));
    await context.close();
  }
  // WebAssembly.Suspending on the page but not in the worker: fall back after start.
  {
    const { context, page, errors, state, run, output } = await open(browser, {
      jspi: true,
      prepare: (context) => context.route('**/assets/worker-*.js', async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, body: `delete WebAssembly.Suspending;\n${await response.text()}` });
      }),
    });
    assert.equal(await page.evaluate(() => document.body.dataset.runtimeMode), 'prompt');
    assert.equal(await page.locator('#mode-note').isVisible(), true);
    await run('print(2 + 3)'); await state('ready'); assert.equal(await output(), '5\n');
    assert.deepEqual(errors, []);
    passed.push('jspi unavailable in the worker: falls back to compatibility mode'); console.error("ok:", passed.at(-1));
    await context.close();
  }
  console.log(JSON.stringify({ result: 'pass', browser: browser.version(), cases: passed }, null, 2));
}).finally(() => new Promise((resolve) => server.close(resolve)));
