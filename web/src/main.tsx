// Starts the web app: sign-in check, top menu and the list of pages. Loaded by web/index.html.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { BrowserRouter, Navigate, NavLink, Route, Routes } from 'react-router-dom';
import { api, ApiError, post } from './api';
import { Login } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { MyShows } from './pages/MyShows';
import { ShowPage } from './pages/Show';
import { AddShow } from './pages/AddShow';
import { Settings } from './pages/Settings';
import { ReviewPage } from './pages/Review';
import { ImportPage } from './pages/Import';
import { RecentPage } from './pages/Recent';
import './styles.css';

// Failed reads are tried twice more, except "not signed in", which trying again can't fix.
const client = new QueryClient({
  defaultOptions: {
    queries: { refetchOnWindowFocus: false, retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2 },
  },
});

// Asks the server whether we are signed in and shows the sign-in page if that fails. This only decides what to draw;
// the server checks every request itself.
function App() {
  const me = useQuery({ queryKey: ['me'], queryFn: () => api('/me') });
  if (me.isLoading) return <div className="loading">Loading…</div>;
  if (me.isError) return <Login />;

  // A full page load, so no show data stays in the browser's memory after signing out.
  const logout = async () => {
    await post('/logout');
    window.location.href = '/';
  };

  return (
    <BrowserRouter>
      <header className="topbar">
        <NavLink to="/" className="brand"><img src="/logo.svg" alt="" width="28" height="28" className="brand-logo" />Seenarr</NavLink>
        <nav>
          <NavLink to="/" end>Dashboard</NavLink>
          <NavLink to="/recent">Recently Watched</NavLink>
          <NavLink to="/shows">My Shows</NavLink>
          <NavLink to="/add">Add Show</NavLink>
          <NavLink to="/import">Import</NavLink>
          <NavLink to="/settings">Settings</NavLink>
          <button className="link" onClick={logout}>Sign out</button>
        </nav>
      </header>
      <main>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/shows" element={<MyShows />} />
          <Route path="/shows/:id" element={<ShowPage />} />
          <Route path="/add" element={<AddShow />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/review" element={<ReviewPage />} />
          <Route path="/import" element={<ImportPage />} />
          <Route path="/recent" element={<RecentPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      <footer className="credit">
        Show data and images from <a href="https://www.tvmaze.com" target="_blank" rel="noreferrer">TVmaze</a>, licensed CC BY-SA 4.0.
      </footer>
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
