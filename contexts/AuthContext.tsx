import type { AuthError, Session, User } from '@supabase/supabase-js';
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

import { warmTodayRates } from '../lib/fx';
import { resetSiteUrl } from '../lib/env';
import { supabase } from '../lib/supabase';

type AuthResult = {
  error: AuthError | null;
};

type SignUpResult = AuthResult & {
  user: User | null;
  session: Session | null;
};

type DeleteAccountError =
  | 'config'
  | 'delete_failed'
  | 'invoke_failed'
  | 'method_not_allowed'
  | 'unauthorized';

type DeleteAccountResult =
  | { ok: true; error: null }
  | { ok: false; error: DeleteAccountError };

type DeleteAccountResponse =
  | { ok: true }
  | { ok: false; error: Exclude<DeleteAccountError, 'invoke_failed'> };

type AuthContextValue = {
  session: Session | null;
  user: User | null;
  /** Changes on every real account identity transition, even A → B → A. */
  accountGeneration: number;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<AuthResult>;
  signUp: (email: string, password: string) => Promise<SignUpResult>;
  sendPasswordReset: (email: string) => Promise<AuthResult>;
  deleteAccount: () => Promise<DeleteAccountResult>;
  signOut: () => Promise<AuthResult>;
  updateName: (name: string) => Promise<AuthResult>;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: PropsWithChildren) {
  const [session, setSession] = useState<Session | null>(null);
  const [accountGeneration, setAccountGeneration] = useState(0);
  const [loading, setLoading] = useState(true);
  const accountIdentityRef = useRef<string | null | undefined>(undefined);
  const sessionUserId = session?.user.id;
  const user = session?.user ?? null;

  function applySession(nextSession: Session | null): void {
    const nextIdentity = nextSession?.user.id ?? null;
    if (accountIdentityRef.current === undefined) {
      accountIdentityRef.current = nextIdentity;
    } else if (accountIdentityRef.current !== nextIdentity) {
      // The ref advances synchronously inside the auth callback. React may
      // batch A → B → A renders, but the generation still advances twice.
      accountIdentityRef.current = nextIdentity;
      setAccountGeneration((generation) => generation + 1);
    }
    setSession(nextSession);
  }

  useEffect(() => {
    let active = true;
    let authEventSeen = false;

    void supabase.auth.getSession().then(({ data, error }) => {
      // onAuthStateChange may win the race with this restoration read. Once an
      // auth event has supplied the newer truth, never let an older getSession
      // completion roll identity (and its generation) backwards.
      if (!active || authEventSeen) {
        return;
      }

      if (error) {
        console.error('Unable to restore the Supabase session:', error.message);
      }

      applySession(data.session);
      setLoading(false);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (active) {
        authEventSeen = true;
        applySession(nextSession);
        setLoading(false);
      }
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!sessionUserId) {
      return;
    }

    void warmTodayRates().catch((error: unknown) => {
      console.error('Unable to warm FX rates after sign-in:', error);
    });
  }, [sessionUserId]);

  async function signIn(email: string, password: string): Promise<AuthResult> {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return { error };
  }

  async function signUp(
    email: string,
    password: string,
  ): Promise<SignUpResult> {
    const { data, error } = await supabase.auth.signUp({ email, password });
    return { error, user: data.user, session: data.session };
  }

  async function sendPasswordReset(email: string): Promise<AuthResult> {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${resetSiteUrl()}/reset-password`,
    });
    return { error };
  }

  async function deleteAccount(): Promise<DeleteAccountResult> {
    try {
      const { data, error } =
        await supabase.functions.invoke<DeleteAccountResponse>(
          'delete-account',
        );

      if (error || !data) {
        return { ok: false, error: 'invoke_failed' };
      }

      if (!data.ok) {
        return { ok: false, error: data.error };
      }

      try {
        const { error: signOutError } = await supabase.auth.signOut({
          scope: 'local',
        });
        if (signOutError) {
          console.error(
            'Unable to clear the local session after account deletion:',
            signOutError.message,
          );
        }
      } catch (error: unknown) {
        console.error(
          'Unable to clear the local session after account deletion:',
          error,
        );
      }
      applySession(null);
      return { ok: true, error: null };
    } catch (error: unknown) {
      console.error('Unable to invoke account deletion:', error);
      return { ok: false, error: 'invoke_failed' };
    }
  }

  async function signOut(): Promise<AuthResult> {
    const { error } = await supabase.auth.signOut();
    return { error };
  }

  async function updateName(name: string): Promise<AuthResult> {
    const { data, error } = await supabase.auth.updateUser({
      data: { name: name.trim() },
    });

    if (!error && data.user) {
      const updatedUser = data.user;
      setSession((current) =>
        current ? { ...current, user: updatedUser } : current,
      );
    }

    return { error };
  }

  return (
    <AuthContext.Provider
      value={{
        session,
        user,
        accountGeneration,
        loading,
        signIn,
        signUp,
        sendPasswordReset,
        deleteAccount,
        signOut,
        updateName,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error('useAuth must be used within AuthProvider.');
  }

  return context;
}
