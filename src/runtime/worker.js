import {
  views,
  STATE,
  RUN,
  REQUEST,
  LENGTH,
  WAITING,
  ANSWER,
  CAPACITY,
  stdinLine,
} from './input-mailbox.js';
let python,
  mailbox,
  answerLine = null,
  runId = 0,
  requestId = 0;
let queuedOutput = [],
  lastFlush = 0,
  queuedSize = 0,
  outputSignal,
  outputId = 0,
  acknowledged = 0,
  drained = null;
function flushOutput() {
  if (!queuedOutput.length) return;
  // Preserve stream ordering while bounding synchronous Python's message rate.
  const flushing = queuedOutput;
  queuedOutput = [];
  queuedSize = 0;
  for (const chunk of flushing) {
    const text = chunk.parts.join('');
    for (let offset = 0; offset < text.length; ) {
      let end = Math.min(offset + 8192, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end -= 1;
      const id = ++outputId;
      send('output', {
        channel: chunk.channel,
        text: text.slice(offset, end),
        outputId: id,
      });
      // Backpressure bounds UI work without discarding any program output.
      if (outputSignal) {
        let acknowledged;
        while ((acknowledged = Atomics.load(outputSignal, 0)) !== id)
          Atomics.wait(outputSignal, 0, acknowledged);
      }
      offset = end;
    }
  }
  lastFlush = performance.now();
}
function queueOutput(channel, text) {
  const tail = queuedOutput.at(-1);
  if (tail?.channel === channel) tail.parts.push(text);
  else queuedOutput.push({ channel, parts: [text] });
  queuedSize += text.length;
  if (queuedSize >= 8192 || performance.now() - lastFlush >= 50) flushOutput();
}
const send = (type, fields = {}) => postMessage({ type, runId, ...fields });
// Without cross-origin isolation there is no mailbox. With JSPI, Python then
// suspends on this promise until the page sends the answer (#56).
self.klodeReadLine = () => {
  flushOutput();
  requestId += 1;
  const request = requestId;
  send('input-request', { requestId: request });
  return new Promise((resolve) => {
    answerLine = { runId, requestId: request, resolve };
  });
};
// Output backpressure without the shared signal: after a write, Python waits
// until the page has shown the output sent so far.
self.klodeOutputPending = () => outputId > acknowledged;
self.klodeOutputShown = () =>
  new Promise((resolve) => {
    drained = resolve;
  });
const JSPI_STREAMS = `
import io, sys, js
from pyodide.ffi import can_run_sync, run_sync
class _KlodeStdin(io.TextIOBase):
    def readable(self):
        return True
    def readline(self, size=-1):
        return run_sync(js.klodeReadLine())
class _KlodeOutput:
    def __init__(self, stream):
        self._stream = stream
    def write(self, text):
        written = self._stream.write(text)
        if js.klodeOutputPending() and can_run_sync():
            run_sync(js.klodeOutputShown())
        return written
    def __getattr__(self, name):
        return getattr(self._stream, name)
sys.stdin = _KlodeStdin()
sys.stdout = _KlodeOutput(sys.stdout)
sys.stderr = _KlodeOutput(sys.stderr)
`;
function readLine() {
  flushOutput();
  const { control } = views(mailbox);
  requestId += 1;
  Atomics.store(control, RUN, runId);
  Atomics.store(control, REQUEST, requestId);
  Atomics.store(control, LENGTH, 0);
  Atomics.store(control, STATE, WAITING);
  send('input-request', { requestId });
  while (Atomics.load(control, STATE) === WAITING)
    Atomics.wait(control, STATE, WAITING);
  const length = Atomics.load(control, LENGTH);
  if (
    Atomics.load(control, STATE) !== ANSWER ||
    Atomics.load(control, RUN) !== runId ||
    Atomics.load(control, REQUEST) !== requestId ||
    length < 0 ||
    length > CAPACITY
  )
    throw new Error('Invalid input mailbox');
  // Return an explicit newline even for empty answers.
  return stdinLine(mailbox);
}
function flushPythonStreams() {
  // Python may buffer writes without a newline. Flush them at execution end.
  try {
    python?.runPython(
      "__import__('sys').stdout.flush(); __import__('sys').stderr.flush()",
    );
  } catch {
    /* Preserve the original program failure if a stream was replaced/closed. */
  }
}
function output(channel) {
  const decoder = new TextDecoder();
  return {
    write(bytes) {
      queueOutput(channel, decoder.decode(bytes, { stream: true }));
      return bytes.length;
    },
  };
}
onmessage = async ({ data }) => {
  try {
    if (data.type === 'initialise') {
      mailbox = data.mailbox;
      if (!mailbox && !('Suspending' in WebAssembly)) {
        send('failed', {
          error: 'This browser cannot pause Python for input',
          unsupported: true,
        });
        return;
      }
      outputSignal = data.outputSignal
        ? new Int32Array(data.outputSignal)
        : null;
      const { loadPyodide } = await import(
        /* @vite-ignore */ `${data.runtimeURL}pyodide.mjs`
      );
      python = await loadPyodide({
        indexURL: data.runtimeURL,
        packages: [],
        stdout: () => {},
        stderr: () => {},
      });
      python.setStdout(output('stdout'));
      python.setStderr(output('stderr'));
      if (mailbox) python.setStdin({ stdin: readLine, isatty: false });
      else {
        python.runPython(JSPI_STREAMS);
        try {
          // WebAssembly.Suspending alone does not prove stack switching works.
          await python.runPythonAsync(
            'from pyodide.ffi import run_sync\nimport js\nrun_sync(js.Promise.resolve(None))',
          );
        } catch (error) {
          send('failed', { error: String(error), unsupported: true });
          return;
        }
      }
      send('ready', {
        isolated: self.crossOriginIsolated,
        version: python.version,
      });
    } else if (data.type === 'output-shown') {
      acknowledged = data.outputId;
      if (acknowledged >= outputId) {
        drained?.();
        drained = null;
      }
    } else if (data.type === 'answer') {
      const pending = answerLine;
      if (pending?.runId !== data.runId || pending.requestId !== data.requestId)
        return;
      answerLine = null;
      // Return an explicit newline even for empty answers.
      pending.resolve(data.line + '\n');
    } else if (data.type === 'run') {
      runId = data.runId;
      requestId = 0;
      queuedOutput = [];
      queuedSize = 0;
      lastFlush = performance.now();
      const globals = python.toPy({ __name__: '__main__' });
      try {
        // No loadPackagesFromImports, micropip or automatic import downloads.
        // runPythonAsync lets JSPI suspend Python while it waits for input.
        const options = { globals, filename: 'main.py' };
        const result = mailbox
          ? python.runPython(data.source, options)
          : await python.runPythonAsync(data.source, options);
        result?.destroy?.();
        flushPythonStreams();
        flushOutput();
        send('completed');
      } finally {
        globals.destroy();
      }
    }
  } catch (error) {
    flushPythonStreams();
    flushOutput();
    send('failed', { error: String(error) });
  }
};
