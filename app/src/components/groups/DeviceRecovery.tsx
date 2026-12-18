import { useState } from 'react';
import { Alert, Button, Checkbox, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader,
  ModalOverlay, Select, Text, Textarea, VStack, useClipboard } from '@chakra-ui/react';
import { LocalizedModalCloseButton } from '../LocalizedModalCloseButton';
import { useLanguage } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { pubkeyToNpub } from '@/src/lib/nostrKeys';
import type { RecoveryChallenge } from '@/src/lib/marmot/deviceRecovery';

const labels = {
  en: {
    recover: 'Recover a group', replace: 'Replace a member’s device', member: 'Choose a member',
    help: 'Ask a current admin for a recovery code. Use the same account on your new device. You can receive future messages. Old messages stay on the original device.',
    admin: 'Only use this for a lost device. Verify the member’s identity in person or through another trusted channel. Recovery requires exactly one enrolled device.',
    generate: 'Create recovery code', copy: 'Copy code', copied: 'Copied', send: 'Request access',
    share: 'Share this code privately with the member. Keep this window open and enter their reply within 15 minutes.',
    reply: 'Send this reply code privately to the admin. After approval, accept the group invitation here.',
    warning: 'The old device will lose access. A former admin will need a separate grant of admin rights.',
    confirm: 'I verified this member and their reply code independently.',
    approve: 'Approve replacement', input: 'Recovery code', response: 'Reply code',
    delivered: 'Replacement approved. Ask the member to accept the invitation.',
    pending: 'Replacement or invitation delivery is unconfirmed. Check with the member before starting another recovery.',
    error: 'Could not verify or complete recovery. Check the account, codes and connection. If the group changed or the code expired, start again.',
    close: 'Close',
  },
  de: {
    recover: 'Gruppe wiederherstellen', replace: 'Gerät eines Mitglieds ersetzen', member: 'Mitglied auswählen',
    help: 'Bitte einen aktuellen Admin um einen Wiederherstellungscode. Nutze auf dem neuen Gerät dasselbe Konto. Du erhältst künftige Nachrichten. Alte Nachrichten bleiben auf dem ursprünglichen Gerät.',
    admin: 'Nur für verlorene Geräte. Prüfe die Identität persönlich oder über einen anderen vertrauten Kanal. Genau ein Gerät muss registriert sein.',
    generate: 'Code erstellen', copy: 'Code kopieren', copied: 'Kopiert', send: 'Zugriff anfragen',
    share: 'Teile den Code privat mit dem Mitglied. Lass dieses Fenster offen und gib die Antwort innerhalb von 15 Minuten ein.',
    reply: 'Sende diesen Antwortcode privat an den Admin. Nimm nach der Freigabe hier die Gruppeneinladung an.',
    warning: 'Das alte Gerät verliert den Zugriff. Bisherige Admin-Rechte müssen erneut erteilt werden.',
    confirm: 'Ich habe das Mitglied und seinen Antwortcode unabhängig geprüft.',
    approve: 'Gerätewechsel bestätigen', input: 'Wiederherstellungscode', response: 'Antwortcode',
    delivered: 'Gerätewechsel bestätigt. Bitte das Mitglied, die Einladung anzunehmen.',
    pending: 'Gerätewechsel oder Zustellung der Einladung unbestätigt. Frage vor einem neuen Versuch beim Mitglied nach.',
    error: 'Wiederherstellung fehlgeschlagen. Prüfe Konto, Codes und Verbindung. Bei Gruppenänderungen oder abgelaufenem Code starte erneut.',
    close: 'Schließen',
  },
};

type Admin = { groupId: string; members: { key: string; name?: string }[] };

export default function DeviceRecovery({ admin }: { admin?: Admin }) {
  const { language } = useLanguage();
  const t = labels[language];
  const [open, setOpen] = useState(false);
  const title = admin ? t.replace : t.recover;
  return <>
    <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>{title}</Button>
    {open && <RecoveryDialog admin={admin} title={title} close={() => setOpen(false)} />}
  </>;
}

function RecoveryDialog({ admin, title, close }: { admin?: Admin; title: string; close(): void }) {
  const { language } = useLanguage();
  const t = labels[language];
  const { beginRecovery, requestRecovery, approveRecovery } = useMarmot();
  const [challenge, setChallenge] = useState<RecoveryChallenge>();
  const [member, setMember] = useState('');
  const [input, setInput] = useState('');
  const [reply, setReply] = useState('');
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [result, setResult] = useState<'delivered' | 'pending'>();
  const output = challenge?.code ?? reply;
  const { onCopy, hasCopied } = useClipboard(output);
  async function submit() {
    setBusy(true);
    setError(false);
    try {
      if (!admin) setReply(await requestRecovery(input.trim()));
      else if (!challenge) setChallenge(await beginRecovery(admin.groupId, member));
      else if (verified) {
        const status = await approveRecovery(challenge, input.trim());
        setResult(status === 'delivered' ? 'delivered' : 'pending');
      }
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  return <Modal isOpen onClose={busy ? () => {} : close} scrollBehavior="inside">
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
            {error && <Alert status="error">{t.error}</Alert>}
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
