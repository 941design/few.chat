import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import type { UserProfile } from '@/src/types';

type Account = { profile: UserProfile; backedUp: boolean };
type Counts = { contacts: number; groups: number };
type Updates = {
  reportAccount: (account: Account | null) => void;
  reportCounts: (counts: Counts) => void;
};

const emptyCounts = { contacts: 0, groups: 0 };
const AccountContext = createContext<Account | null>(null);
const CountsContext = createContext<Counts>(emptyCounts);
const UpdatesContext = createContext<Updates | null>(null);

// The public header exists before either session loads. Only the matching
// controls need to render when a session reports an avatar or an unread count.
export function NavigationProvider({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(null);
  const [counts, setCounts] = useState(emptyCounts);
  const updates = useMemo<Updates>(() => ({
    reportAccount: setAccount,
    reportCounts: next => setCounts(previous =>
      previous.contacts === next.contacts && previous.groups === next.groups ? previous : next),
  }), []);

  return (
    <UpdatesContext.Provider value={updates}>
      <AccountContext.Provider value={account}>
        <CountsContext.Provider value={account ? counts : emptyCounts}>{children}</CountsContext.Provider>
      </AccountContext.Provider>
    </UpdatesContext.Provider>
  );
}

export function useNavigationUpdates() {
  const updates = useContext(UpdatesContext);
  if (!updates) throw new Error('Missing NavigationProvider');
  return updates;
}

export function useNavigationAccount() {
  return useContext(AccountContext);
}

export function useNavigationCounts() {
  return useContext(CountsContext);
}
