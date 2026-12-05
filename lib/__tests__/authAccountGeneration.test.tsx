import { beforeEach, expect, jest, test } from '@jest/globals';
import type {
  AuthChangeEvent,
  Session,
} from '@supabase/supabase-js';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { AuthProvider, useAuth } from '../../contexts/AuthContext';
import { supabase } from '../supabase';

jest.mock('../supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn(),
      onAuthStateChange: jest.fn(),
      signInWithPassword: jest.fn(),
      signUp: jest.fn(),
      resetPasswordForEmail: jest.fn(),
      signOut: jest.fn(),
      updateUser: jest.fn(),
    },
    functions: { invoke: jest.fn() },
  },
}));

jest.mock('../fx', () => ({ warmTodayRates: jest.fn(async () => undefined) }));
jest.mock('../env', () => ({ resetSiteUrl: () => 'https://example.test' }));

const mockGetSession = supabase.auth.getSession as unknown as jest.Mock<
  () => Promise<{
    data: { session: Session | null };
    error: null;
  }>
>;
const mockOnAuthStateChange =
  supabase.auth.onAuthStateChange as unknown as jest.Mock<
    (
      callback: (event: AuthChangeEvent, session: Session | null) => void,
    ) => { data: { subscription: { unsubscribe: () => void } } }
  >;

function authSession(userId: string, accessToken: string): Session {
  return {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: 1_800_000_000,
    refresh_token: `refresh-${accessToken}`,
    user: {
      id: userId,
      app_metadata: {},
      user_metadata: {},
      aud: 'authenticated',
      created_at: '2026-12-01T00:00:00Z',
    },
  };
}

type Snapshot = Readonly<{
  userId: string | null;
  accountGeneration: number;
  loading: boolean;
}>;

let latest: Snapshot | null = null;

function Consumer() {
  const { user, accountGeneration, loading } = useAuth();
  latest = { userId: user?.id ?? null, accountGeneration, loading };
  return null;
}

beforeEach(() => {
  jest.clearAllMocks();
  latest = null;
});

test('auth generation records A → B → A and sign-out, but not same-account refreshes', async () => {
  const accountA = authSession('account-a', 'a-1');
  const accountB = authSession('account-b', 'b-1');
  let authCallback:
    | ((event: AuthChangeEvent, session: Session | null) => void)
    | null = null;
  mockGetSession.mockImplementation(async () => ({
    data: { session: accountA },
    error: null,
  }));
  mockOnAuthStateChange.mockImplementation(
    (callback: (event: AuthChangeEvent, session: Session | null) => void) => {
      authCallback = callback;
      return { data: { subscription: { unsubscribe: jest.fn() } } };
    },
  );

  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <AuthProvider>
        <Consumer />
      </AuthProvider>,
    );
  });
  expect(latest).toEqual({
    userId: 'account-a',
    accountGeneration: 0,
    loading: false,
  });

  await act(async () => {
    authCallback?.('TOKEN_REFRESHED', authSession('account-a', 'a-2'));
    authCallback?.('USER_UPDATED', authSession('account-a', 'a-2'));
  });
  expect(latest?.accountGeneration).toBe(0);

  // One React batch ends at the original id, but the synchronous identity ref
  // observes both genuine transitions and advances twice.
  await act(async () => {
    authCallback?.('SIGNED_IN', accountB);
    authCallback?.('SIGNED_IN', authSession('account-a', 'a-3'));
  });
  expect(latest).toMatchObject({
    userId: 'account-a',
    accountGeneration: 2,
  });

  await act(async () => {
    authCallback?.('SIGNED_OUT', null);
    authCallback?.('SIGNED_IN', authSession('account-a', 'a-4'));
  });
  expect(latest).toMatchObject({
    userId: 'account-a',
    accountGeneration: 4,
  });
  expect(mockGetSession).toHaveBeenCalledTimes(1);

  await act(async () => {
    renderer!.unmount();
  });
});

test('an auth event wins over an older getSession restoration result', async () => {
  let resolveRestore!: (value: {
    data: { session: Session | null };
    error: null;
  }) => void;
  mockGetSession.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveRestore = resolve;
      }),
  );
  let authCallback:
    | ((event: AuthChangeEvent, session: Session | null) => void)
    | null = null;
  mockOnAuthStateChange.mockImplementation((callback) => {
    authCallback = callback;
    return { data: { subscription: { unsubscribe: jest.fn() } } };
  });

  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <AuthProvider>
        <Consumer />
      </AuthProvider>,
    );
  });
  await act(async () => {
    authCallback?.('SIGNED_IN', authSession('account-b', 'b-1'));
  });
  await act(async () => {
    resolveRestore({
      data: { session: authSession('account-a', 'stale-a') },
      error: null,
    });
  });

  expect(latest).toMatchObject({
    userId: 'account-b',
    accountGeneration: 0,
    loading: false,
  });
  await act(async () => {
    renderer!.unmount();
  });
});
