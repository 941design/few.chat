import { useState } from 'react';
import { Alert, Button, Checkbox, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader,
  ModalOverlay, Select, Text, Textarea, VStack, useClipboard } from '@chakra-ui/react';
import { LocalizedModalCloseButton } from '../LocalizedModalCloseButton';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { pubkeyToNpub } from '@/src/lib/nostrKeys';
import { RecoveryClockError, type RecoveryChallenge } from '@/src/lib/marmot/deviceRecovery';

type Admin = { groupId: string; members: { key: string; name?: string }[] };

export default function DeviceRecovery({ admin }: { admin?: Admin }) {
  const t = useCopy().groups.deviceRecovery;
  const [open, setOpen] = useState(false);
  const title = admin ? t.replace : t.recover;
  return <>
    <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>{title}</Button>
    {open && <RecoveryDialog admin={admin} title={title} close={() => setOpen(false)} />}
  </>;
}

function RecoveryDialog({ admin, title, close }: { admin?: Admin; title: string; close(): void }) {
  const t = useCopy().groups.deviceRecovery;
  const { beginRecovery, requestRecovery, approveRecovery } = useMarmot();
  const [challenge, setChallenge] = useState<RecoveryChallenge>();
  const [member, setMember] = useState('');
  const [input, setInput] = useState('');
  const [reply, setReply] = useState('');
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'clock' | 'error'>();
  const [result, setResult] = useState<'delivered' | 'pending'>();
  const output = challenge?.code ?? reply;
  const { onCopy, hasCopied } = useClipboard(output);
  async function submit() {
    setBusy(true);
    setError(undefined);
    try {
      if (!admin) setReply(await requestRecovery(input.trim()));
      else if (!challenge) setChallenge(await beginRecovery(admin.groupId, member));
      else if (verified) {
        const status = await approveRecovery(challenge, input.trim());
        setResult(status === 'delivered' ? 'delivered' : 'pending');
      }
    } catch (cause) { setError(cause instanceof RecoveryClockError ? 'clock' : 'error'); }
    finally { setBusy(false); }
  }
  return <Modal isOpen onClose={busy ? () => {} : close} scrollBehavior="inside"
    closeOnEsc={!output || !!result} closeOnOverlayClick={!output || !!result}>
    <ModalOverlay />
    <ModalContent>
      <ModalHeader>{title}</ModalHeader>
      <LocalizedModalCloseButton isDisabled={busy} />
      <ModalBody>
        <VStack align="stretch" spacing={3}>
          {result ? <Alert status={result === 'delivered' ? 'success' : 'warning'}>{t[result]}</Alert> : <>
            <Text>{output ? (admin ? t.share : t.reply) : (admin ? t.admin : t.help)}</Text>
            {admin && <>
              <Select aria-label={t.member} placeholder={t.member} isDisabled={busy || !!challenge}
                value={member} onChange={event => setMember(event.target.value)}>
                {admin.members.map(({ key, name }) => <option key={key} value={key}>{name} {pubkeyToNpub(key)}</option>)}
              </Select>
              {member && <Text fontSize="sm" overflowWrap="anywhere">{pubkeyToNpub(member)}</Text>}
            </>}
            {output && <>
              <Textarea readOnly aria-label={admin ? t.input : t.response} value={output} onFocus={e => e.target.select()} />
              <Button onClick={onCopy}>{hasCopied ? t.copied : t.copy}</Button>
            </>}
            {!reply && (!admin || challenge) && <Input aria-label={admin ? t.response : t.input} maxLength={512}
              placeholder={admin ? t.response : t.input} isDisabled={busy} autoComplete="off" value={input}
              onChange={event => { setInput(event.target.value); setVerified(false); }} />}
            {challenge && <>
              <Alert status="warning">{t.warning}</Alert>
              <Checkbox isChecked={verified} isDisabled={busy} onChange={e => setVerified(e.target.checked)}>{t.confirm}</Checkbox>
            </>}
            {error && <Alert status="error">{t[error]}</Alert>}
          </>}
        </VStack>
      </ModalBody>
      <ModalFooter gap={2} flexWrap="wrap">
        <Button variant="ghost" isDisabled={busy} onClick={close}>{t.close}</Button>
        {!result && !reply && <Button isLoading={busy} onClick={submit}
          isDisabled={admin ? challenge ? !verified || !input.trim() : !member : !input.trim()}>
          {admin ? challenge ? t.approve : t.generate : t.send}
        </Button>}
      </ModalFooter>
    </ModalContent>
  </Modal>;
}
