import { CODING_MAX_DELIVERY } from '@alfred/contracts';
import { ArtifactError, type ArtifactStore } from '../artifacts.js';
import { CodingRunnerError, type CodingRunner } from './runner-client.js';

export interface StoredTaskFile {
  path: string;
  attachmentId: string;
  filename: string;
  sizeBytes: number;
}

/**
 * Copy files of a coding task into Alfred's file store, so they can be sent to the owner. The runner decides what is
 * a file of the task (inside its directory, no links out, no git internals); the store refuses executables and files
 * over its size limit. A refusal is reported per file, never thrown, so one bad file does not hide the others.
 */
export async function storeTaskFiles(
  runner: Pick<CodingRunner, 'file'>,
  artifacts: Pick<ArtifactStore, 'put'>,
  taskId: string,
  paths: string[],
): Promise<{ stored: StoredTaskFile[]; failed: Array<{ path: string; error: string }> }> {
  const stored: StoredTaskFile[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  const wanted = [...new Set(paths)];
  for (const path of wanted.slice(0, CODING_MAX_DELIVERY)) {
    try {
      const f = await runner.file(taskId, path);
      const a = await artifacts.put({
        direction: 'OUT',
        source: 'generated',
        sourceRef: `coding:${taskId}:${f.path}`,
        filename: f.path.split('/').pop() ?? 'file',
        mimeType: 'application/octet-stream', // generic: the store decides from the bytes and the name
        data: f.data,
      });
      stored.push({
        path: f.path,
        attachmentId: a.id,
        filename: a.filename,
        sizeBytes: a.sizeBytes,
      });
    } catch (e) {
      if (!(e instanceof CodingRunnerError || e instanceof ArtifactError)) throw e;
      failed.push({ path, error: e.message });
    }
  }
  for (const path of wanted.slice(CODING_MAX_DELIVERY))
    failed.push({ path, error: `at most ${CODING_MAX_DELIVERY} files per delivery` });
  return { stored, failed };
}
