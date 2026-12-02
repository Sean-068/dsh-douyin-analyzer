import { createWriteStream } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, normalize, win32 } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { probeVideo } from './video-probe.js';

function findAttachment(videoPath, session, attachments, filesystem) {
  if (typeof videoPath !== 'string' || !isAbsolute(videoPath)
    || !session?.deriveMessages || !attachments?.fileHostPath || !attachments?.readFileStream) return;

  const requested = normalize(videoPath);
  for (const message of session.deriveMessages().toReversed()) {
    if (message.role !== 'user' || message.source?.kind !== 'user') continue;
    for (const block of message.content) {
      if (block.type !== 'file' || typeof block.attachment?.name !== 'string') continue;
      const ref = block.attachment;
      const name = basename(win32.basename(ref.name));
      const extension = extname(name).toLowerCase();
      if (extension !== '.mp4' && extension !== '.mov') continue;

      let hostPath;
      try {
        hostPath = attachments.fileHostPath(ref);
      } catch {
        // Ignore stale or invalid references from imported history.
        continue;
      }
      if (!hostPath) continue;
      const visiblePath = filesystem?.processPathFromHostPath
        ? filesystem.processPathFromHostPath(hostPath)
        : hostPath;
      if (visiblePath && normalize(visiblePath) === requested) return { ref, name, extension };
    }
  }
}

export async function probeSessionVideo(args, { workspaceRoot, signal, session, attachments, filesystem }) {
  signal?.throwIfAborted();
  const attachment = findAttachment(args.videoPath, session, attachments, filesystem);
  if (!attachment) return probeVideo(args, { workspaceRoot, signal });

  // Only a reference already attributed to the user in this session can supply bytes.
  const directory = await mkdtemp(join(await realpath(workspaceRoot), '.dsh-douyin-upload-'));
  try {
    const videoPath = join(directory, `upload${attachment.extension}`);
    const source = attachments.readFileStream(attachment.ref, signal);
    await pipeline(source, createWriteStream(videoPath, { flags: 'wx', mode: 0o600 }), { signal });
    const result = await probeVideo({ ...args, videoPath }, { workspaceRoot, signal });
    if (result.metadata) result.metadata.fileName = attachment.name;
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
