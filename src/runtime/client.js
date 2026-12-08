import {
  CAPACITY,
  HEADER_BYTES,
  invalidLine,
  submit,
} from './input-mailbox.js';
import { createPromptRuntime } from './prompt-runtime.js';

// How Python waits for input() (#56). Isolated pages use the shared mailbox.
// Without isolation, JSPI lets the worker suspend Python instead. Without
// either, Python runs on the page and asks with a dialog, as wasm.ch does.
export function runtimeMode(scope = globalThis) {
  if (
    scope.crossOriginIsolated &&
    typeof scope.SharedArrayBuffer === 'function'
  )
    return 'isolated';
  if (
    typeof scope.WebAssembly === 'object' &&
    'Suspending' in scope.WebAssembly
  )
    return 'jspi';
  return 'prompt';
}
const runtimeURL = () => new URL(__KLODE_RUNTIME_PATH__, location.origin).href;

export function createRuntime(onEvent, mode = runtimeMode()) {
  let current;
  function use(next) {
    onEvent({ type: 'mode', mode: next });
    current =
      next === 'prompt'
        ? createPromptRuntime(onEvent, runtimeURL())
        : createWorkerRuntime(onEvent, next, () => {
            // JSPI is announced but does not work: fall back once more.
            use('prompt');
            current.initialise();
          });
  }
  use(mode);
  return {
    initialise: () => current.initialise(),
    run: (source) => current.run(source),
    answer: (identity, line) => current.answer(identity, line),
    stop: () => current.stop(),
  };
}

function createWorkerRuntime(onEvent, mode, onUnsupported) {
  const isolated = mode === 'isolated';
  let worker,
    buffer,
    generation = 0,
    nextRun = 0,
    activeRun = null,
    pending = null,
    state;
  const emitState = (value) => {
    state = value;
    onEvent({ type: 'state', state });
  };
  function initialise() {
    worker?.terminate();
    generation += 1;
    activeRun = null;
    pending = null;
    const currentGeneration = generation;
    const outputBuffer = isolated ? new SharedArrayBuffer(4) : null;
    const outputSignal = outputBuffer && new Int32Array(outputBuffer);
    buffer = isolated ? new SharedArrayBuffer(HEADER_BYTES + CAPACITY) : null;
    emitState('loading');
    try {
      worker = new Worker(new URL('./worker.js', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = ({ data }) => {
        if (currentGeneration !== generation) return;
        if (data.type === 'ready' && state === 'loading') {
          emitState('ready');
          return;
        }
        if (data.type === 'failed' && state === 'loading') {
          if (data.unsupported) {
            worker.terminate();
            generation += 1;
            onUnsupported();
            return;
          }
          emitState('failed');
          onEvent({ type: 'error', text: data.error });
          return;
        }
        if (data.runId !== activeRun || activeRun === null) return;
        if (data.type === 'output') {
          onEvent(data);
          requestAnimationFrame(() => {
            if (currentGeneration !== generation) return;
            if (!outputSignal) {
              worker.postMessage({
                type: 'output-shown',
                outputId: data.outputId,
              });
              return;
            }
            Atomics.store(outputSignal, 0, data.outputId);
            Atomics.notify(outputSignal, 0);
          });
        }
        if (data.type === 'input-request') {
          pending = { runId: data.runId, requestId: data.requestId };
          emitState('waiting-for-input');
          onEvent({ type: 'input', identity: pending });
        }
        if (data.type === 'completed' || data.type === 'failed') {
          activeRun = null;
          pending = null;
          emitState('ready');
          if (data.type === 'failed')
            onEvent({ type: 'error', text: data.error });
        }
      };
      worker.onerror = (event) => {
        if (currentGeneration !== generation) return;
        activeRun = null;
        pending = null;
        emitState('failed');
        onEvent({
          type: 'error',
          text:
            event.message ||
            'Python worker could not start. Try resetting the runtime.',
        });
      };
      worker.postMessage({
        type: 'initialise',
        mailbox: buffer,
        outputSignal: outputBuffer,
        runtimeURL: runtimeURL(),
      });
    } catch (error) {
      emitState('failed');
      onEvent({ type: 'error', text: String(error) });
    }
  }
  return {
    initialise,
    run(source) {
      if (state !== 'ready') return false;
      activeRun = ++nextRun;
      pending = null;
      emitState('running');
      worker.postMessage({ type: 'run', runId: activeRun, source });
      return true;
    },
    answer(identity, line) {
      if (
        state !== 'waiting-for-input' ||
        !pending ||
        identity.runId !== pending.runId ||
        identity.requestId !== pending.requestId
      )
        return { ok: false, error: 'Obsolete input request.' };
      let result;
      if (buffer)
        result = submit(buffer, identity.runId, identity.requestId, line);
      else {
        const error = invalidLine(line);
        result = error ? { ok: false, error } : { ok: true };
        if (result.ok)
          worker.postMessage({ type: 'answer', ...identity, line });
      }
      if (result.ok) {
        pending = null;
        emitState('running');
      }
      return result;
    },
    stop() {
      emitState('stopping');
      initialise();
    },
  };
}
