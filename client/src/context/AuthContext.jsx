import { createContext, useContext, useEffect, useRef, useState } from 'react';
import api from '../api';
import { supabase } from '../supabase';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [needsRoleSelection, setNeedsRoleSelection] = useState(false);
  const [authError, setAuthError] = useState('');
  const hydrationVersion = useRef(0);

  useEffect(() => {
    let active = true;

    async function hydrateUser(session) {
      const version = ++hydrationVersion.current;
      if (!session) {
        if (active) {
          setUser(null);
          setNeedsRoleSelection(false);
          setAuthError('');
          setLoading(false);
        }
        return;
      }

      try {
        const { data } = await api.get('/auth/me', {
          headers: { Authorization: `Bearer ${session.access_token}` }
        });
        if (active && version === hydrationVersion.current) {
          setUser(data.user);
          setNeedsRoleSelection(Boolean(data.needsRoleSelection));
          setAuthError('');
        }
      } catch (error) {
        if (active && version === hydrationVersion.current) {
          setUser(null);
          setAuthError(error.response?.data?.error || 'Unable to load your account');
        }
      } finally {
        if (active && version === hydrationVersion.current) setLoading(false);
      }
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setLoading(true);
      void hydrateUser(session);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  async function login(email, password) {
    setLoading(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      const { data: profile } = await api.get('/auth/me', {
        headers: { Authorization: `Bearer ${data.session.access_token}` }
      });
      setUser(profile.user);
      setNeedsRoleSelection(Boolean(profile.needsRoleSelection));
      setAuthError('');
      return { ok: true, needsRoleSelection: Boolean(profile.needsRoleSelection) };
    } catch (error) {
      return { ok: false, error: error.response?.data?.error || error.message || 'Login failed' };
    } finally {
      setLoading(false);
    }
  }

  async function loginWithGoogle() {
    setLoading(true);
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: `${window.location.origin}/auth/callback` }
      });
      if (error) throw error;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message || 'Google login failed' };
    } finally {
      setLoading(false);
    }
  }

  async function register(payload) {
    setLoading(true);
    try {
      const { data, error } = await supabase.auth.signUp({
        email: payload.email,
        password: payload.password,
        options: {
          data: { name: payload.name, city: payload.city || '' },
          emailRedirectTo: `${window.location.origin}/auth/callback`
        }
      });
      if (error) throw error;
      if (data.session) {
        const { data: profile } = await api.get('/auth/me', {
          headers: { Authorization: `Bearer ${data.session.access_token}` }
        });
        setUser(profile.user);
        setNeedsRoleSelection(Boolean(profile.needsRoleSelection));
        setAuthError('');
        return {
          ok: true,
          confirmationRequired: false,
          needsRoleSelection: Boolean(profile.needsRoleSelection)
        };
      }
      return { ok: true, confirmationRequired: true, needsRoleSelection: true };
    } catch (error) {
      return { ok: false, error: error.response?.data?.error || error.message || 'Registration failed' };
    } finally {
      setLoading(false);
    }
  }

  async function selectRole(role, orgData = {}) {
    setLoading(true);
    try {
      let payload = { role };

      // If creating organization, create it first
      if (role === 'organization_admin' && orgData.orgName) {
        const { data: orgRes } = await api.post('/organizations/create', {
          name: orgData.orgName,
          type: orgData.orgType,
          location: orgData.orgLocation,
          email: orgData.orgEmail
        });
        payload.organizationId = orgRes.organization.id;
      }

      const { data } = await api.post('/auth/select-role', payload);

      setUser(data.user);
      setNeedsRoleSelection(false);

      return { ok: true };
    } catch (error) {
      const errorMsg = error.response?.data?.error || error.message || 'Failed to select role';
      return { ok: false, error: errorMsg };
    } finally {
      setLoading(false);
    }
  }

  async function logout() {
    await supabase.auth.signOut();
    setUser(null);
    setNeedsRoleSelection(false);
    setAuthError('');
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        login,
        loginWithGoogle,
        register,
        logout,
        selectRole,
        loading,
        needsRoleSelection,
        setNeedsRoleSelection,
        authError
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
