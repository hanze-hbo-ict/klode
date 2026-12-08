// Compatibility mode (#56): for browsers that offer neither cross-origin
// isolation nor JSPI, so a worker cannot pause Python for input. Python runs on
// the page itself, as on wasm.ch: input() asks with prompt(), and a program that
// keeps running is offered a stop with confirm(). The page cannot update while
// Python runs, so the console shows output when the program asks or finishes.
export const STOP_QUESTION_MS = 5000;
const CONTEXT_CHARS = 1000;
const SIGINT = 2;

export function createPromptRuntime(onEvent, runtimeURL, dialogs = globalThis) {
  let python,
    state,
    loading = null,
    transcript = '',
    stopRequested = false,
    deadline = Infinity,
    startedAt = 0,
    nextRun = 0;
  const emitState = (value) => {
    state = value;
    onEvent({ type: 'state', state });
  };
  const show = (text) => {
    transcript = (transcript + text).slice(-CONTEXT_CHARS);
    onEvent({ type: 'output', text });
  };
  // The dialog shows the latest output, which ends with the input() prompt.
  function context() {
    const start =
      transcript.length < CONTEXT_CHARS ? 0 : transcript.indexOf('\n') + 1;
    return transcript.slice(start) || 'Input:';
  }
  function ask() {
    const answer = dialogs.prompt(context(), '');
    deadline = performance.now() + STOP_QUESTION_MS;
    if (answer === null) {
      // Cancel stops the program: Python sees end of input.
      stopRequested = true;
      return null;
    }
    show(answer + '\n');
    return answer + '\n';
  }
  // Pyodide reads element 0 of the interrupt buffer between bytecodes, so this
  // getter runs during long computations without slowing them down.
  function checkStop() {
    if (performance.now() < deadline) return 0;
    const seconds = Math.round((performance.now() - startedAt) / 1000);
    if (
      dialogs.confirm(
        `Your program has been running for ${seconds} seconds. ` +
          'The console updates when it asks for input or finishes.\n\n' +
          'Stop the program?',
      )
    ) {
      stopRequested = true;
      deadline = Infinity;
      return SIGINT;
    }
    deadline = performance.now() + STOP_QUESTION_MS;
    return 0;
  }
  function output() {
    const decoder = new TextDecoder();
    return {
      write(bytes) {
        show(decoder.decode(bytes, { stream: true }));
        return bytes.length;
      },
    };
  }
  async function load() {
    const { loadPyodide } = await import(
      /* @vite-ignore */ `${runtimeURL}pyodide.mjs`
    );
    const runtime = await loadPyodide({
      indexURL: runtimeURL,
      packages: [],
      stdout: () => {},
      stderr: () => {},
    });
    runtime.setStdout(output());
    runtime.setStderr(output());
    runtime.setStdin({ stdin: ask, isatty: false });
    runtime.setInterruptBuffer({
      get 0() {
        return checkStop();
      },
      set 0(_) {},
    });
    return runtime;
  }
  function execute(run, source) {
    if (run !== nextRun || state !== 'running') return;
    transcript = '';
    stopRequested = false;
    startedAt = performance.now();
    deadline = startedAt + STOP_QUESTION_MS;
    const globals = python.toPy({ __name__: '__main__' });
    let failure = null;
    try {
      // No loadPackagesFromImports, micropip or automatic import downloads.
      python.runPython(source, { globals, filename: 'main.py' })?.destroy?.();
    } catch (error) {
      failure = error;
    } finally {
      deadline = Infinity;
      try {
        // Python may buffer writes without a newline. Flush them at the end.
        python.runPython(
          "__import__('sys').stdout.flush(); __import__('sys').stderr.flush()",
        );
      } catch {
        /* Keep the program's own failure if a stream was replaced/closed. */
      }
      globals.destroy();
    }
    emitState('ready');
    if (failure && !stopRequested)
      onEvent({ type: 'error', text: String(failure) });
  }
  return {
    async initialise() {
      if (python) return emitState('ready');
      emitState('loading');
      loading ??= load();
      try {
        python = await loading;
        emitState('ready');
      } catch (error) {
        loading = null;
        emitState('failed');
        onEvent({ type: 'error', text: String(error) });
      }
    },
    run(source) {
      if (state !== 'ready') return false;
      const run = ++nextRun;
      emitState('running');
      // Let the page show the cleared console first: Python blocks it.
      requestAnimationFrame(() => setTimeout(() => execute(run, source)));
      return true;
    },
    // Input is answered in the dialog, never in the console.
    answer: () => ({ ok: false, error: 'Obsolete input request.' }),
    stop() {
      // Only reachable before Python starts: once it runs, the page is blocked.
      nextRun += 1;
      if (state === 'running') emitState('ready');
    },
  };
}
