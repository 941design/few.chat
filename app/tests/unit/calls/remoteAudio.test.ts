import { afterEach, expect, it, vi } from 'vitest';
import { attachRemoteAudio } from '@/src/lib/calls/remoteAudio';

afterEach(() => vi.unstubAllGlobals());

it('retries blocked playback on a gesture, then detaches the stream', async () => {
  vi.stubGlobal('document', new EventTarget());
  const play = vi.fn().mockRejectedValueOnce({ name: 'NotAllowedError' }).mockResolvedValue(undefined);
  const audio = { play, srcObject: null } as unknown as HTMLAudioElement;
  const stream = {} as MediaStream;
  const dispose = attachRemoteAudio(audio, stream);
  expect(audio.srcObject).toBe(stream);
  await Promise.resolve();
  document.dispatchEvent(new Event('click'));
  document.dispatchEvent(new Event('keydown'));
  expect(play).toHaveBeenCalledTimes(2);
  dispose();
  expect(audio.srcObject).toBeNull();
});

it('ignores a playback rejection after hangup', async () => {
  vi.stubGlobal('document', new EventTarget());
  const play = vi.fn().mockRejectedValue({ name: 'NotAllowedError' });
  const dispose = attachRemoteAudio({ play } as unknown as HTMLAudioElement, {} as MediaStream);
  dispose();
  await Promise.resolve();
  document.dispatchEvent(new Event('click'));
  expect(play).toHaveBeenCalledOnce();
});
