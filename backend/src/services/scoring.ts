import baseVariant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant, QuickJSWASMModule } from 'quickjs-emscripten-core';

export interface ScoringResult {
  totalScore: number;
  maxScore: number;
  severityLabel: string;
  alertTriggered: boolean;
}

export class ScoringError extends Error {
  status = 400;
}

const TIMEOUT_MS = 200;
// A second limit that does not depend on the clock, which some hosts freeze while code runs.
// The interpreter also calls the interrupt handler every ~10,000 steps; real scoring needs a handful.
const MAX_INTERRUPT_CHECKS = 50;
const MEMORY_LIMIT_BYTES = 16 * 1024 * 1024;
const MAX_STACK_BYTES = 512 * 1024;
const MAX_OUTPUT_CHARS = 10_000;

// One interpreter engine is kept, because loading a new one per run uses up the memory of a small
// host. Every run still gets its own runtime and context, and nothing is carried over between runs.
let engine: Promise<QuickJSWASMModule> | undefined;

// QuickJS's own memory limit does not count the contents of strings and arrays in this build, so the
// real ceiling is the engine's WebAssembly memory, which cannot grow past `maximum` (64 KB pages).
function newEngine(): Promise<QuickJSWASMModule> {
  const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: 512 }); // 16 MB, at most 32 MB
  return newQuickJSWASMModuleFromVariant(newVariant(baseVariant, { wasmMemory }));
}

/** Warm-up / self-test, called once at startup so a broken install fails fast. */
export async function initScoringEngine(): Promise<void> {
  await runExecutableScoringCode('return { totalScore: 1, maxScore: 1, severityLabel: "ok", alertTriggered: false };', {});
}

/**
 * Executes clinician-defined rating-scale scoring logic inside a separate QuickJS
 * WebAssembly interpreter. Unlike Node's `vm` module (which is NOT a security
 * boundary and can be escaped to reach `process`), the scoring code here shares no
 * objects with the host: input goes in as a JSON string and output comes back as a
 * JSON string. CPU time, memory and stack depth are all capped. Each run
 * has its own runtime, and the engine is replaced if a run ever breaks it.
 */
export async function runExecutableScoringCode(
  code: string,
  responses: Record<string, unknown>
): Promise<ScoringResult> {
  const quickjs = await (engine ??= newEngine());
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(MAX_STACK_BYTES);
  const deadline = Date.now() + TIMEOUT_MS;
  let checks = 0;
  runtime.setInterruptHandler(() => ++checks > MAX_INTERRUPT_CHECKS || Date.now() > deadline);
  const ctx = runtime.newContext();

  try {
    const input = JSON.stringify(JSON.stringify(responses ?? {}));
    const source =
      `"use strict";\n` +
      `JSON.stringify((function (responses) {\n${code}\n})(JSON.parse(${input})));`;

    const evaluated = ctx.evalCode(source, 'scoring.js');
    if (evaluated.error) {
      const err = ctx.dump(evaluated.error);
      evaluated.error.dispose();
      const message =
        typeof err === 'object' && err ? `${err.name || 'Error'}: ${err.message || ''}` : String(err);
      throw new ScoringError(`Scoring code failed: ${message}`.slice(0, 500));
    }
    const raw = ctx.dump(evaluated.value);
    evaluated.value.dispose();

    if (typeof raw !== 'string' || raw.length > MAX_OUTPUT_CHARS) {
      throw new ScoringError('Scoring code must return { totalScore, maxScore, severityLabel, alertTriggered }');
    }
    const out = JSON.parse(raw);
    if (!out || typeof out !== 'object') {
      throw new ScoringError('Scoring code must return { totalScore, maxScore, severityLabel, alertTriggered }');
    }
    return {
      totalScore: Number(out.totalScore) || 0,
      maxScore: Number(out.maxScore) || 0,
      severityLabel: String(out.severityLabel || 'Unclassified').slice(0, 120),
      alertTriggered: Boolean(out.alertTriggered),
    };
  } catch (err) {
    if (err instanceof ScoringError) throw err;
    // Out-of-memory / stack overflow can abort the WASM instance itself, so do not use it again.
    engine = undefined;
    throw new ScoringError(`Scoring code failed: ${(err as Error)?.message || 'aborted'}`.slice(0, 500));
  } finally {
    try {
      ctx.dispose();
      runtime.dispose();
    } catch {
      engine = undefined; // could not be cleaned up, so do not use it again
    }
  }
}
