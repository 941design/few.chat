import { useEffect, useRef } from 'react';
import dynamic from 'next/dynamic';
import { Button, HStack, Portal } from '@chakra-ui/react';
import { useCallStore } from '@/src/lib/calls/callStore';
import { useCopy } from '@/src/context/LanguageContext';
import { attachRemoteAudio } from '@/src/lib/calls/remoteAudio';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { getCallManager } from './IncomingCallWatcher';

// Keep audio playing across the loading, failed and full UI states, including
// voice-only calls whose participant tiles never mount a video element.
function RemoteAudio({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const audio = ref.current;
    if (!audio) return;
    return attachRemoteAudio(audio, stream);
  }, [stream]);
  return <audio ref={ref} />;
}

function CallFallback({ retry }: { retry?: () => void }) {
  const copy = useCopy();
  return (
    <HStack position="fixed" bottom={4} right={4} zIndex={1400} data-testid="call-loading">
      {retry && <Button onClick={retry}>{copy.relayErrors.retry}</Button>}
      <Button colorScheme="danger" onClick={() => void getCallManager()?.hangup()}>
        {copy.calls.hangUp}
      </Button>
    </HStack>
  );
}

const CallScreen = dynamic(() => import('./CallScreen').then(module => module.CallScreen), {
  ssr: false,
  loading: ({ error, retry }) => <CallFallback retry={error ? retry : undefined} />,
});

export function ActiveCallOverlay() {
  const { pubkeyHex } = useNostrIdentity();
  const { active, incoming } = useCallStore();
  useEffect(() => {
    if (incoming) void import('./CallScreen').catch(() => {});
  }, [incoming]);
  if (!active) return null;
  return (
    <Portal>
      {active.participants.map(peer => peer.pubkey !== pubkeyHex && peer.stream && (
        <RemoteAudio key={peer.pubkey} stream={peer.stream} />
      ))}
      <CallScreen />
    </Portal>
  );
}
