import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../supabase';

export default function ResetPassword() {
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [hasRecoverySession, setHasRecoverySession] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    let recoveryEstablished = false;
    let fallbackTimer;

    const establishRecoverySession = (session) => {
      if (!active || !session) return;
      recoveryEstablished = true;
      window.clearTimeout(fallbackTimer);
      setHasRecoverySession(true);
      setError('');
      setLoading(false);
    };

    const searchParams = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const hasRecoveryLinkParams =
      searchParams.get('type') === 'recovery' ||
      Boolean(searchParams.get('code')) ||
      hashParams.get('type') === 'recovery' ||
      Boolean(hashParams.get('access_token'));

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') {
        establishRecoverySession(session);
      } else if (event === 'SIGNED_IN' && hasRecoveryLinkParams) {
        establishRecoverySession(session);
      }
    });

    void (async () => {
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (!active || recoveryEstablished) return;

      if (!sessionError && data.session && hasRecoveryLinkParams) {
        establishRecoverySession(data.session);
        return;
      }

      if (!hasRecoveryLinkParams) {
        setHasRecoverySession(false);
        setError('This password reset link is invalid or has expired. Request a new recovery email.');
        setLoading(false);
      }
    })();

    fallbackTimer = window.setTimeout(() => {
      if (!active || recoveryEstablished) return;
      setHasRecoverySession(false);
      setError('This password reset link is invalid or has expired. Request a new recovery email.');
      setLoading(false);
    }, 4000);

    return () => {
      active = false;
      window.clearTimeout(fallbackTimer);
      subscription.unsubscribe();
    };
  }, []);

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');

    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Password confirmation does not match.');
      return;
    }

    setSubmitting(true);
    const { error: updateError } = await supabase.auth.updateUser({ password });
    setSubmitting(false);

    if (updateError) {
      setError(updateError.message);
      return;
    }

    await supabase.auth.signOut();
    navigate('/login', { replace: true });
  }

  if (loading) {
    return <main className="min-h-screen flex items-center justify-center">Validating recovery link...</main>;
  }

  return (
    <main className="min-h-screen bg-slate-100/60 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-3xl shadow-card p-8">
        <h1 className="text-2xl font-bold text-brand-600 mb-6">Reset Password</h1>

        {hasRecoverySession ? (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">New password</label>
              <input
                type="password"
                required
                minLength={6}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="new-password"
                className="w-full rounded-xl border border-slate-200 px-4 py-3 focus:ring-2 focus:ring-brand-500 outline-none"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Confirm password</label>
              <input
                type="password"
                required
                minLength={6}
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                className="w-full rounded-xl border border-slate-200 px-4 py-3 focus:ring-2 focus:ring-brand-500 outline-none"
              />
            </div>
            {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</p>}
            <button
              type="submit"
              disabled={submitting}
              className="w-full bg-brand-600 hover:bg-brand-700 text-white font-semibold py-3 rounded-xl disabled:opacity-60"
            >
              {submitting ? 'Updating...' : 'Update Password'}
            </button>
          </form>
        ) : (
          <div className="space-y-4">
            {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</p>}
            <button
              type="button"
              onClick={() => navigate('/login', { replace: true })}
              className="w-full rounded-xl border border-slate-200 px-4 py-3 font-semibold text-slate-700"
            >
              Request a new recovery email
            </button>
          </div>
        )}
      </div>
    </main>
  );
}
