import { useEffect, useState } from 'react';
import api from '../api';

// Shown above the dashboard when an organization has invited this person.
export default function OrganizationInvitations() {
  const [invitations, setInvitations] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    api
      .get('/invitations')
      .then(({ data }) => active && setInvitations(data.invitations))
      .catch((err) => console.error('Failed to load invitations:', err));
    return () => {
      active = false;
    };
  }, []);

  async function answer(invitation, reply) {
    setBusy(true);
    setError('');
    try {
      await api.post(`/invitations/${invitation.id}/${reply}`);
      if (reply === 'accept') {
        // The role and organization have changed, so load the right dashboard.
        window.location.reload();
        return;
      }
      setInvitations((current) => current.filter((item) => item.id !== invitation.id));
    } catch (err) {
      setError(err.response?.data?.error || 'Something went wrong. Please try again.');
    }
    setBusy(false);
  }

  if (!invitations.length) return null;

  return (
    <section aria-label="Organization invitations" className="max-w-7xl mx-auto px-6 pt-6 space-y-4">
      {invitations.map((invitation) => (
        <div key={invitation.id} className="bg-white rounded-2xl p-6 border-2 border-blue-300">
          <h2 className="font-bold text-slate-900">
            {invitation.organization_name} has invited you to join as staff
            {invitation.position ? ` (${invitation.position})` : ''}
          </h2>
          <p className="text-sm text-slate-700 mt-2">
            If you accept, your account becomes a therapist account and you leave any organization you belong to now.
            Administrators of {invitation.organization_name} will be able to see all your appointments and session
            notes, including earlier ones. Accept only if you know this organization.
          </p>
          <div className="flex gap-3 mt-4">
            <button
              onClick={() => answer(invitation, 'accept')}
              disabled={busy}
              className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-60"
            >
              Accept
            </button>
            <button
              onClick={() => answer(invitation, 'decline')}
              disabled={busy}
              className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 text-sm font-semibold hover:bg-slate-50 disabled:opacity-60"
            >
              Decline
            </button>
          </div>
        </div>
      ))}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </section>
  );
}
