/** Keep remote audio independent of the video UI and browser autoplay policy. */
export function attachRemoteAudio(audio: HTMLAudioElement, stream: MediaStream) {
  let disposed = false;
  function removeListeners() {
    document.removeEventListener('click', play, { capture: true });
    document.removeEventListener('keydown', play, { capture: true });
  }
  async function play() {
    removeListeners();
    try {
      await audio.play();
    } catch (error) {
      if (disposed || (error as Error)?.name !== 'NotAllowedError') return;
      document.addEventListener('click', play, { capture: true });
      document.addEventListener('keydown', play, { capture: true });
    }
  }
  audio.srcObject = stream;
  void play();
  return () => {
    disposed = true;
    removeListeners();
    audio.srcObject = null;
  };
}
