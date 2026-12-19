import { POLLS_ENABLED } from '@/src/config/features';
import { parseStructured } from './parseStructured';

/** Apply the same visibility rule to group chat and live and restored unread counts. */
export function isHiddenPollMessage(content: string): boolean {
  if (POLLS_ENABLED || !content?.trimStart().startsWith('{')) return false;
  const type = parseStructured(content)?.type;
  return type === 'poll_open' || type === 'poll_close';
}
