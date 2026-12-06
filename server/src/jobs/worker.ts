import { parentPort, workerData } from 'node:worker_threads';
import { runPipeline, PipelineError, type PipelineInput } from './pipeline.js';
import { CancelledError } from '../signing/signer.js';

interface WorkerData {
  input: PipelineInput;
  cancelFlag: SharedArrayBuffer;
}

const { input, cancelFlag } = workerData as WorkerData;
const flag = new Int32Array(cancelFlag);
const post = (m: unknown) => parentPort!.postMessage(m);

runPipeline(
  input,
  {
    stage: (stage, progress, message) => post({ t: 'stage', stage, progress, message }),
    log: (level, message) => post({ t: 'log', level, message }),
  },
  () => Atomics.load(flag, 0) === 1,
)
  .then((report) => post({ t: 'done', report }))
  .catch((e: unknown) => {
    if (e instanceof CancelledError) post({ t: 'cancelled' });
    else post({ t: 'error', message: (e as Error).message, report: e instanceof PipelineError ? e.report : null });
  });
