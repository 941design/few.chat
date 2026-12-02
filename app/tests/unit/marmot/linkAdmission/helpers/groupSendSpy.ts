/**
 * AC-CHAN-3 helper: a spy on the MLS group send path, reused by every story that must show "no admin-channel flow
 * sends an MLS application message to the main group". `group.send` is the single path through which the library
 * publishes application rumors (kind 445) to a group.
 *
 *   const spy = createGroupSendSpy();
 *   const group = spy.group('g1', admins);           // a fake group whose send is spied; use as the adminsOf source
 *   const real = spy.wrap(realGroup);                // or wrap a real library group
 *   ...run the flows...
 *   spy.expectNoSends();
 */
import { expect, vi, type Mock } from 'vitest';

interface SendableGroup { id: string; send: (...args: never[]) => unknown }

export interface GroupSendSpy {
  /** `groupId` of every recorded `group.send` call, in order. */
  readonly calls: string[];
  /** A minimal fake group (id, admins, send) whose `send` is spied. */
  group(id: string, admins: readonly string[]): { id: string; admins: string[]; send: Mock<() => Promise<undefined>> };
  /** Returns a Proxy of a real group that records `send` and then forwards it. */
  wrap<G extends SendableGroup>(group: G): G;
  expectNoSends(): void;
}

export function createGroupSendSpy(): GroupSendSpy {
  const calls: string[] = [];
  return {
    calls,
    group(id, admins) {
      return { id, admins: [...admins], send: vi.fn(async () => { calls.push(id); return undefined; }) };
    },
    wrap(group) {
      return new Proxy(group, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (prop !== 'send' || typeof value !== 'function') return value;
          return (...args: unknown[]) => { calls.push(target.id); return (value as (...a: unknown[]) => unknown).apply(target, args); };
        },
      });
    },
    expectNoSends() {
      expect(calls).toEqual([]);
    },
  };
}
