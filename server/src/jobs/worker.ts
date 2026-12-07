import { parentPort, threadId, workerData } from 'node:worker_threads';
import { logger, errInfo } from '../diag.js';
import { runPipeline, PipelineError, type PipelineInput } from './pipeline.js';
import { CancelledError } from '../signing/signer.js';

interface WorkerData {
  input: PipelineInput;
  cancelFlag: SharedArrayBuffer;
}

const { input, cancelFlag } = workerData as WorkerData;
const log = logger('worker', { job: input.jobId, thread: threadId });
const flag = new Int32Array(cancelFlag);
const post = (m: unknown) => parentPort!.postMessage(m);
const started = Date.now();

log.info('worker started', {
  ipa: input.ipaPath.split(/[\\/]/).slice(-1)[0],
  profiles: input.profiles.length,
  tweaks: input.tweaks.length,
  runtime: input.runtime?.label ?? null,
  maxEntries: input.limits.maxEntries,
  maxTotalMB: Math.round(input.limits.maxTotalBytes / 1048576),
  rssMB: Math.round(process.memoryUsage().rss / 1048576),
});

// Nothing inside a worker may fail quietly: an error that escapes the pipeline is logged here and reported to the
// queue, which would otherwise only see "exited unexpectedly".
let reported = false;
const report = (message: string, rep: unknown = null) => {
  if (reported) return;
  reported = true;
  post({ t: 'error', message, report: rep });
};
process.on('unhandledRejection', (reason) => {
  log.error('unhandled promise rejection in worker', { elapsedMs: Date.now() - started, err: errInfo(reason) });
  report(`Unexpected error in the signing worker: ${errInfo(reason).message}`);
});
process.on('uncaughtException', (e) => {
  log.error('uncaught exception in worker', { elapsedMs: Date.now() - started, err: errInfo(e) });
  report(`Unexpected error in the signing worker: ${errInfo(e).message}`);
});
process.on('exit', (code) => {
  log.info('worker exiting', { code, elapsedMs: Date.now() - started, reported, rssMB: Math.round(process.memoryUsage().rss / 1048576) });
});

runPipeline(
  input,
  {
    stage: (stage, progress, message) => post({ t: 'stage', stage, progress, message }),
    log: (level, message) => post({ t: 'log', level, message }),
  },
  () => Atomics.load(flag, 0) === 1,
)
  .then((rep) => {
    log.info('pipeline finished', { elapsedMs: Date.now() - started, timings: rep.timings, outputBytes: rep.output?.size, outputSha256: rep.output?.sha256, warnings: rep.warnings.length });
    reported = true;
    post({ t: 'done', report: rep });
  })
  .catch((e: unknown) => {
    if (e instanceof CancelledError) {
      log.warn('pipeline cancelled', { elapsedMs: Date.now() - started });
      reported = true;
      post({ t: 'cancelled' });
    } else if (e instanceof PipelineError) {
      log.error('pipeline failed', { elapsedMs: Date.now() - started, timings: e.report.timings, signed: e.report.outcome.signed, verified: e.report.outcome.verified, err: errInfo(e) });
      report(e.message, e.report);
    } else {
      log.error('pipeline threw a non-PipelineError', { elapsedMs: Date.now() - started, err: errInfo(e) });
      report((e as Error)?.message ?? String(e));
    }
  });
