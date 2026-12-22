// Sign-in page, shown by main.tsx whenever the server says we aren't signed in. On a new install, where no login exists
// yet, the same page asks the first visitor to create it.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, post } from '../api';

export function Login() {
  const qc = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const setup = useQuery({ queryKey: ['setup'], queryFn: () => api<{ needed: boolean; minLength: number }>('/setup') });
  const first = setup.data?.needed === true;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (first) await post('/setup', { username, password, password2 });
      else await post('/login', { username, password });
      // Asks "am I signed in?" again, which makes main.tsx switch to the app.
      await qc.invalidateQueries({ queryKey: ['me'] });
    } catch (err) {
      setError((err as Error).message);
      // Somebody else may have created the login meanwhile: ask again which form belongs here.
      void qc.invalidateQueries({ queryKey: ['setup'] });
      setBusy(false);
    }
  };

  return (
    <form className="login" onSubmit={submit}>
      <img src="/logo.svg" alt="" width="64" height="64" className="login-logo" />
      <h1>Seenarr</h1>
      {first && <p className="muted">Welcome. Create the login for this Seenarr. The password needs at least {setup.data!.minLength} characters.</p>}
      <label>
        Username
        <input type="text" autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} />
      </label>
      <label>
        Password
        <input type="password" autoComplete={first ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} />{/* guard:allow (an input field, holds no value) */}
      </label>
      {first && (
        <label>
          Password again
          <input type="password" autoComplete="new-password" value={password2} onChange={(e) => setPassword2(e.target.value)} />
        </label>
      )}
      {setup.isError && <p className="error" role="alert">Seenarr does not answer. Reload the page in a moment.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy || setup.isPending || !username || !password || (first && !password2)}>{first ? 'Create login' : 'Sign in'}</button>
    </form>
  );
}
