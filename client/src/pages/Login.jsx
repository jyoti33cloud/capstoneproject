import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useLang } from '../context/LangContext';
import { supabase } from '../supabase';

export default function Login() {
  const { login, loginWithGoogle, loading, authError } = useAuth();
  const { t, lang, toggle } = useLang();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // authError explains why someone already logged in was sent back here.
  const [err, setErr] = useState(authError);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [recoveryMessage, setRecoveryMessage] = useState('');

  async function handleSubmit(e) {
    e.preventDefault();
    setErr('');
    const r = await login(email, password);
    if (r.ok) {
      navigate(r.needsRoleSelection ? '/select-role' : '/home');
    }
    else setErr(r.error);
  }

  async function handleGoogleSignIn() {
    setErr('');
    const result = await loginWithGoogle();
    if (!result.ok) setErr(result.error);
  }

  async function handleForgotPassword(e) {
    e.preventDefault();
    setErr('');
    setRecoveryMessage('');

    if (!recoveryEmail.trim()) {
      setErr('Enter your email address first');
      return;
    }

    const redirectTo = `${window.location.origin}/auth/reset-password`;
    const { error } = await supabase.auth.resetPasswordForEmail(recoveryEmail.trim(), { redirectTo });
    if (error) {
      setErr(error.message);
    } else {
      setRecoveryMessage('Password recovery instructions have been sent to your email.');
    }
  }

  return (
    <div className="min-h-screen bg-slate-100/60 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-3xl shadow-card p-8">
        <div className="flex items-center justify-between mb-6">
          <h1 className="text-3xl font-bold text-brand-600">
            Asha <span className="np text-2xl">(आशा)</span>
          </h1>
          <button
            type="button"
            onClick={toggle}
            className="px-3 py-1 rounded-full border border-slate-200 text-xs font-medium hover:bg-slate-50"
          >
            <span className={lang === 'en' ? 'text-brand-600 font-semibold' : 'text-slate-500'}>EN</span>
            <span className="mx-1.5 text-slate-300">|</span>
            <span className={`np ${lang === 'ne' ? 'text-brand-600 font-semibold' : 'text-slate-500'}`}>नेपाली</span>
          </button>
        </div>

        <p className="text-slate-600 mb-8">{t('home_subtitle')}</p>

        <div className="flex justify-center mb-8">
          <button type="button" onClick={handleGoogleSignIn} disabled={loading}
            className="w-full rounded-xl border border-slate-200 px-4 py-3 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60">
            Continue with Google
          </button>
        </div>

        <div className="relative mb-6">
          <div className="absolute inset-0 flex items-center">
            <div className="w-full border-t border-slate-200"></div>
          </div>
          <div className="relative flex justify-center text-sm">
            <span className="px-2 bg-white text-slate-500">or</span>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">{t('email')}</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="off"
              placeholder="example@email.com"
              className="w-full rounded-xl border border-slate-200 px-4 py-3 focus:ring-2 focus:ring-brand-500 focus:border-brand-500 outline-none"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">{t('password')}</label>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="off"
              placeholder="••••••••"
              className="w-full rounded-xl border border-slate-200 px-4 py-3 focus:ring-2 focus:ring-brand-500 focus:border-brand-500 outline-none"
            />
          </div>

          {err && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{err}</p>}
          {recoveryMessage && <p className="text-sm text-green-600 bg-green-50 rounded-lg px-3 py-2">{recoveryMessage}</p>}

          <button
            disabled={loading}
            className="w-full bg-brand-600 hover:bg-brand-700 text-white font-semibold py-3 rounded-xl transition disabled:opacity-60"
          >
            {loading ? t('loading') : t('login')}
          </button>
        </form>

        <div className="mt-4 text-right">
          <button
            type="button"
            onClick={() => {
              setShowForgotPassword((visible) => !visible);
              setErr('');
              setRecoveryMessage('');
              setRecoveryEmail(email);
            }}
            className="text-sm text-brand-600 hover:underline"
          >
            {showForgotPassword ? 'Cancel' : 'Forgot password?'}
          </button>
        </div>

        {showForgotPassword && (
          <form onSubmit={handleForgotPassword} className="space-y-3 rounded-xl border border-slate-200 p-4">
            <label className="block text-sm font-medium text-slate-700">Recovery email</label>
            <input
              type="email"
              required
              value={recoveryEmail}
              onChange={(event) => setRecoveryEmail(event.target.value)}
              autoComplete="email"
              className="w-full rounded-xl border border-slate-200 px-4 py-3 focus:ring-2 focus:ring-brand-500 outline-none"
              placeholder="example@email.com"
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl border border-brand-600 text-brand-600 font-semibold py-2.5 hover:bg-brand-50 disabled:opacity-60"
            >
              Send recovery email
            </button>
          </form>
        )}

        {recoveryMessage && <p className="text-sm text-emerald-700 bg-emerald-50 rounded-lg px-3 py-2">{recoveryMessage}</p>}
        {err && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{err}</p>}

        <p className="text-center text-sm text-slate-600 mt-6">
          {t('no_account')}{' '}
          <Link to="/register" className="text-brand-600 font-semibold hover:underline">
            {t('register')}
          </Link>
        </p>
      </div>
    </div>
  );
}
