import { snapshotGroupUnread } from '@/src/lib/unreadStore';
import { Alert, CloseButton, Button, HStack, Textarea, Text, useToast } from '@chakra-ui/react';
import { delMany } from 'idb-keyval';
import { remoteTextEnabled, uncertainTexts } from '@/src/lib/marmot/send/tabText';
import { useCopy } from '@/src/context/LanguageContext';
import React, { useEffect, useState } from 'react';
import ChatBox from '@/src/components/chat/ChatBox';
import { useMarmot } from '@/src/context/MarmotContext';
import { hasMessage, type ChatMessage } from '@/src/lib/marmot/chatPersistence';
import { getDeviceResetGeneration } from '@/src/lib/storage';
import { isDeviceWipeFenced } from '@/src/lib/deviceWipeLock';
import { loadGroup, isDeprecated } from '@/src/lib/marmot/groupStorage';
import { mirroredThread } from '@/src/lib/marmot/mirroredThread';
import type { Group } from '@/src/types';

const noAction = async () => {};
const noReactions = new Map();

export default function WaitingGroupThread({ group, draft }: { group: Group; draft: { current: string } }) {
  const { groups: copy } = useCopy();
  const toast = useToast();
  const [text, setText] = useState(draft.current);
  const [pending, setPending] = useState(false);
  const viewport = React.useRef<HTMLDivElement>(null);
  const { verifyGroupView, reportGroupRead, sendTabText, accountPubkey, chatVersion, groupDataVersion } = useMarmot();
  const [generation] = useState(getDeviceResetGeneration);
  const unreadRows = React.useMemo(() => snapshotGroupUnread(group.id, accountPubkey ?? ''), [group.id, accountPubkey]);
  const [snapshot, setSnapshot] = useState<{ unread: Set<string>; key: string; cursor?: string; messages: ChatMessage[] }>();
  const initialRead = React.useRef(true);
  const [retrying, setRetrying] = useState(false);
  const [resumeVersion, setResumeVersion] = useState(0);
  const key = `${accountPubkey ?? ''}:${group.id}:${group.createdAt}:${groupDataVersion}:${resumeVersion}`;
  const authorized = !!accountPubkey && group.accountPubkey === accountPubkey && group.memberPubkeys.includes(accountPubkey)
    && !group.fenced && !group.disbanded && !group.unloadable && !isDeprecated(group);

  useEffect(() => {
    const resume = () => {
      setSnapshot(undefined);
      setResumeVersion((version) => version + 1);
    };
    const visible = () => { if (document.visibilityState === 'visible') resume(); };
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', visible);
    };
  }, []);

  useEffect(() => {
    let current = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    if (authorized && verifyGroupView) {
      // Only the first authorized read can use the list snapshot. A resume,
      // lease check retry or cross-tab update always reads current storage.
      const owner = initialRead.current && !resumeVersion ? accountPubkey : undefined;
      void mirroredThread(group.id, owner).then(async ({ cursor, messages, stored }) => {
        if (!current) return;
        initialRead.current = false;
        const row = await loadGroup(group.id, accountPubkey);
        if (!current) return;
        const allowed = await verifyGroupView(group.id, group.createdAt);
        if (!current) return;
        setRetrying(allowed === undefined);
        if (!allowed) {
          setSnapshot(undefined);
          if (allowed === undefined) retry = setTimeout(() => setResumeVersion(v => v + 1), 3000);
          return;
        }
        if (!current || !row || row.accountPubkey !== accountPubkey || row.createdAt !== group.createdAt ||
            !row.memberPubkeys.includes(accountPubkey) || row.disbanded || row.fenced || row.unloadable || isDeprecated(row) ||
            generation !== getDeviceResetGeneration() || isDeviceWipeFenced()) {
          if (current) setSnapshot(undefined);
          return;
        }
        setSnapshot(previous => ({ key, cursor, messages, unread: previous?.unread ?? new Set(unreadRows(stored).map(row => row.id)) }));
      }).catch(() => { if (current) setSnapshot(undefined); });
    }
    return () => { current = false; clearTimeout(retry); };
  }, [unreadRows, authorized, key, verifyGroupView, accountPubkey, generation, group.id, group.createdAt, chatVersion, groupDataVersion, resumeVersion]);

  useEffect(() => {
    if (!authorized || snapshot?.key !== key || !reportGroupRead || typeof IntersectionObserver === 'undefined') return;
    const { cursor } = snapshot;
    const end = snapshot.messages.at(-1)?.id;
    if (!end || !cursor || !viewport.current) return;
    // A delayed append can sort above the visible end. Both must have been
    // seen in this snapshot before its entire append prefix can be read.
    const unseen = new Set<Element>();
    for (const id of new Set([cursor, end])) {
      const row = viewport.current.querySelector('[data-testid="msg-' + CSS.escape(id) + '"]');
      if (!row) return;
      unseen.add(row);
    }
    let watching = true;
    const observer = new IntersectionObserver(entries => {
      if (!watching || document.visibilityState !== 'visible' || !document.hasFocus()) return;
      for (const entry of entries) if (entry.isIntersecting) unseen.delete(entry.target);
      if (!unseen.size) {
        watching = false;
        observer.disconnect();
        reportGroupRead(group.id, group.createdAt, cursor);
      }
    });
    for (const row of unseen) observer.observe(row);
    return () => { watching = false; observer.disconnect(); };
  }, [authorized, snapshot, key, reportGroupRead, group.id, group.createdAt]);

  if (!authorized || snapshot?.key !== key) return retrying ? <Text role="status">{copy.loading}</Text> : null;
  async function send() {
    if (!sendTabText || !text.trim() || pending) return;
    setPending(true);
    draft.current = '';
    const outcome = await sendTabText(group, text.trim()).catch(() => 'unknown');
    if (outcome === 'refused') draft.current = text;
    else setText('');
    if (outcome !== 'confirmed') toast({
      status: 'warning', title: outcome === 'refused' ? copy.tabRefused : copy.tabUnknown,
      isClosable: true, duration: 12_000,
    });
    setPending(false);
  }
  return <>
    <div ref={viewport}><ChatBox threadId={group.id} pubkey={accountPubkey} profileMap={{}}
    openingUnread={snapshot.unread} messages={snapshot.messages} loading={false}
    sendMessage={noAction} sendImageMessage={noAction} handleDeleteMessage={noAction} handleEditMessage={noAction}
    reactionsByMessageId={noReactions} allowMessageActions={false} allowPollMessages isGroupContext readOnly /></div>
    {sendTabText && <HStack>
      {pending ? <Text flex={1}>{text}</Text> :
        <Textarea data-testid="tab-text" aria-label={copy.tabDraft} placeholder={copy.tabDraft}
          rows={2} value={text} onChange={(event) => {
            draft.current = event.target.value;
            setText(draft.current);
          }} />}
      <Button data-testid="tab-send" isLoading={pending} isDisabled={!text.trim()} onClick={send}>{copy.tabSend}</Button>
    </HStack>}
  </>;
}

// Keep unresolved attempts visible when this page becomes the owner, or the
// user returns after losing the original reply. Dismissal never retries a send.
export function GroupDeliveryWarning({ group }: { group: Group }) {
  const { groups: copy, layout } = useCopy();
  const [unresolved, setUnresolved] = useState<string[]>([]);
  useEffect(() => {
    const owner = group.accountPubkey;
    if (!owner) return;
    let live = true;
    const check = () => {
      void uncertainTexts(owner, group.id, group.createdAt, hasMessage).then(ids => {
        if (live) setUnresolved(ids);
      }).catch(() => {});
    };
    check();
    if (!remoteTextEnabled) return () => { live = false; };
    const timer = setInterval(check, 10_000);
    return () => { live = false; clearInterval(timer); };
  }, [group.id, group.createdAt, group.accountPubkey]);
  return unresolved.length ? <Alert status="warning">
    {copy.tabUnknown}
    <CloseButton aria-label={layout.closeDialogLabel} ml="auto" onClick={() => {
      void delMany(unresolved).then(() => setUnresolved([])).catch(() => {});
    }} />
  </Alert> : null;
}
