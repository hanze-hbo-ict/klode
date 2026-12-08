// Compatibility mode (#56): for browsers that offer neither cross-origin
// isolation nor JSPI, so a worker cannot pause Python for input. Python runs on
// the page itself, as on wasm.ch: input() asks with prompt(), and a program that
// keeps running is offered a stop with confirm(). The page cannot update while
// Python runs, so the console shows the output when the program finishes.
export const STOP_QUESTION_MS = 5000;
const CONTEXT_CHARS = 1000;
const SIGINT = 2;
// Repeat the interrupt for programs that catch it, but leave Pyodide time to
// report the one that ends the program.
const REPEAT_INTERRUPT_MS = 200;
// A dialog that returns faster than a person can answer was never shown: the
// window blocks dialogs (Electron, for one, does not implement prompt()).
const UNSHOWN_DIALOG_MS = 50;
const BLOCKED_INPUT =
  'This browser window blocks dialogs, so input() cannot ask for an answer here. ' +
  'Programs without input() still run.';
const BLOCKED_STOP =
  'The program was stopped after running for 5 seconds: this browser window ' +
  'blocks the dialog that asks whether to stop it.';
// A stop interrupts Python until the program ends, also when it catches the
// first KeyboardInterrupt or EOFError. Only those stop errors are hidden.
const STOP_ERROR = /(KeyboardInterrupt|EOFError)[^\n]*\s*$/u;

// Pyodide reads the interrupt buffer after a fixed number of checks, so in a
// tight loop every interrupt can land inside the same try block and be caught.
// The first interrupt of a stop therefore makes every line of main.py raise,
// including lines in except blocks, until the run ends.
const STOP_GUARD = `
import signal, sys
_klode_monitoring = sys.monitoring
_KLODE_TOOL = 4
def _klode_stop_line(code, line):
    if code.co_filename != 'main.py':
        return _klode_monitoring.DISABLE
    raise KeyboardInterrupt
def _klode_interrupt(signum, frame):
    if _klode_monitoring.get_tool(_KLODE_TOOL) is None:
        _klode_monitoring.use_tool_id(_KLODE_TOOL, 'klode-stop')
        _klode_monitoring.register_callback(_KLODE_TOOL, _klode_monitoring.events.LINE, _klode_stop_line)
        _klode_monitoring.set_events(_KLODE_TOOL, _klode_monitoring.events.LINE)
    raise KeyboardInterrupt
def _klode_end_stop():
    if _klode_monitoring.get_tool(_KLODE_TOOL) is not None:
        _klode_monitoring.set_events(_KLODE_TOOL, 0)
        _klode_monitoring.register_callback(_KLODE_TOOL, _klode_monitoring.events.LINE, None)
        _klode_monitoring.free_tool_id(_KLODE_TOOL)
        _klode_monitoring.restart_events()
signal.signal(signal.SIGINT, _klode_interrupt)
`;

// Calls a dialog and reports whether a person could have answered it.
function timed(dialog) {
  const started = performance.now();
  let answer;
  try {
    answer = dialog();
  } catch {
    return { answer: null, shown: false };
  }
  return { answer, shown: performance.now() - started >= UNSHOWN_DIALOG_MS };
}

export function createPromptRuntime(onEvent, runtimeURL, dialogs = globalThis) {
  let python,
    state,
    loading = null,
    transcript = '',
    stopping = false,
    interruptedAt = -Infinity,
    stopNotice = '',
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
  function stop(notice = '') {
    stopping = true;
    stopNotice = notice;
    deadline = Infinity;
  }
  function ask() {
    // After a stop, Python sees end of input without another dialog.
    if (stopping) return null;
    const { answer, shown } = timed(() => dialogs.prompt(context(), ''));
    deadline = performance.now() + STOP_QUESTION_MS;
    if (typeof answer !== 'string') {
      // Cancel stops the program; a blocked dialog stops it with a notice.
      stop(shown ? '' : BLOCKED_INPUT);
      return null;
    }
    show(answer + '\n');
    return answer + '\n';
  }
  // Pyodide reads element 0 of the interrupt buffer between bytecodes, so this
  // getter runs during long computations without slowing them down.
  function interrupt() {
    const now = performance.now();
    if (now - interruptedAt < REPEAT_INTERRUPT_MS) return 0;
    interruptedAt = now;
    return SIGINT;
  }
  function checkStop() {
    if (stopping) return interrupt();
    if (performance.now() < deadline) return 0;
    const seconds = Math.round((performance.now() - startedAt) / 1000);
    const { answer, shown } = timed(() =>
      dialogs.confirm(
        `Your program has been running for ${seconds} seconds. ` +
          'The console updates when it finishes.\n\nStop the program?',
      ),
    );
    if (!shown) stop(BLOCKED_STOP);
    else if (answer) stop();
    else deadline = performance.now() + STOP_QUESTION_MS;
    return stopping ? interrupt() : 0;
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
    runtime.runPython(STOP_GUARD);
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
    stopping = false;
    interruptedAt = -Infinity;
    stopNotice = '';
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
      const stopped = stopping;
      stopping = false;
      deadline = Infinity;
      if (stopped && failure && STOP_ERROR.test(String(failure)))
        failure = null;
      try {
        python.runPython('_klode_end_stop()');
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
    const text = [failure ? String(failure) : '', stopNotice]
      .filter(Boolean)
      .join('\n\n');
    if (text) onEvent({ type: 'error', text });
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
