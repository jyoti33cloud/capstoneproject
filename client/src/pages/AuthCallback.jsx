import { useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

export default function AuthCallback() {
  const { user, loading, needsRoleSelection, authError } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (!loading && user) {
      navigate(needsRoleSelection ? '/select-role' : '/home', { replace: true });
    } else if (!loading && !authError) {
      navigate('/login', { replace: true });
    }
  }, [authError, loading, navigate, needsRoleSelection, user]);

  if (authError) {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center gap-4 p-6 text-center">
        <p className="text-red-700">{authError}</p>
        <Link to="/login" className="text-brand-600 font-semibold hover:underline">Return to sign in</Link>
      </main>
    );
  }

  return <main className="min-h-screen flex items-center justify-center">Completing sign in...</main>;
}