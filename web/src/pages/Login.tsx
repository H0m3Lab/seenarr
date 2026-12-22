// Sign-in page, shown by main.tsx whenever the server says we aren't signed in.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { post } from '../api';

export function Login() {
  const qc = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await post('/login', { username, password });
      // Asks "am I signed in?" again, which makes main.tsx switch to the app.
      await qc.invalidateQueries({ queryKey: ['me'] });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <form className="login" onSubmit={submit}>
      <img src="/logo.svg" alt="" width="64" height="64" className="login-logo" />
      <h1>Seenarr</h1>
      <label>
        Username
        <input type="text" autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} />
      </label>
      <label>
        Password
        <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      {error && <p className="error">{error}</p>}
      <button className="primary" disabled={busy || !username || !password}>Sign in</button>
    </form>
  );
}
