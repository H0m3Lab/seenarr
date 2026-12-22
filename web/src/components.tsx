// Small display pieces shared by the pages: poster, progress bar, badges and the show row. They only draw what they are given.
import { Link } from 'react-router-dom';
import { epCode, fmtAir, fmtDate, type LastWatch, type ShowSummary } from './api';

// Falls back to the show's title when there is no poster.
export function Poster({ show }: { show: Pick<ShowSummary, 'poster_file' | 'title'> }) {
  return show.poster_file
    ? <img className="poster" src={`/api/v1/posters/${show.poster_file}`} alt="" loading="lazy" />
    : <div className="poster poster-empty">{show.title}</div>;
}

export function ProgressBar({ percent }: { percent: number }) {
  return <div className="bar" aria-label={`${percent}% complete`}><div style={{ width: `${percent}%` }} /></div>;
}

export function Badge({ kind, children }: { kind: string; children: React.ReactNode }) {
  return <span className={`badge badge-${kind}`}>{children}</span>;
}

export function Availability({ available }: { available: boolean }) {
  return available ? <Badge kind="ok">Available</Badge> : null;
}

// Display names for where a watch came from. Recently Watched also builds its filter buttons from this list.
export const SOURCE_LABEL:Record<string, string> = {
  manual: 'Marked by hand',
  plex: 'Plex',
  trakt: 'Trakt',
  prime: 'Prime Video',
  netflix: 'Netflix',
};

type Mode ='continue' | 'new' | 'soon' | 'caught' | 'notStarted' | 'ended' | 'recent';

/** One dashboard row. What it says depends on the section it's in. */
export function ShowRow({ show, mode, watch }: { show: ShowSummary; mode: Mode; watch?: LastWatch }) {
  const p = show.progress;
  const seen = watch ?? p.lastWatched;
  const next = p.nextToWatch;
  const toAir = p.nextToAir;
  return (
    <Link to={`/shows/${show.id}`} className="row">
      <Poster show={show} />
      <div className="row-body">
        <h3>{show.title}</h3>
        {(mode === 'continue' || mode === 'new') && next && (
          <p>
            <strong>Next: {epCode(next)}</strong>{next.title ? ` · ${next.title}` : ''} <Availability available={next.available} />
          </p>
        )}
        {mode === 'continue' && p.nextAfterLast && <p className="muted">After your last watch: {epCode(p.nextAfterLast)}</p>}
        {mode === 'new' && next && <p className="muted">Aired {fmtAir(next)}</p>}
        {(mode === 'continue' || mode === 'new') && (
          <p className="muted">
            {p.remaining} left
            {p.lastWatched ? ` · last watched ${epCode(p.lastWatched)}${p.lastWatched.watchedAt ? ` on ${fmtDate(p.lastWatched.watchedAt)}` : ''}` : ''}
          </p>
        )}
        {mode === 'soon' && toAir && <p><strong>{fmtAir(toAir)}</strong> · {epCode(toAir)}{toAir.title ? ` · ${toAir.title}` : ''}</p>}
        {mode === 'caught' && <p className="muted">Caught up · {p.watched} of {p.aired}{toAir ? ` · next airs ${fmtAir(toAir)}` : ''}</p>}
        {mode === 'notStarted' && <p className="muted">{p.aired} aired · {show.status}</p>}
        {mode === 'recent' && seen && (
          <>
            <p>
              <strong>{epCode(seen)}</strong>{seen.title ? ` · ${seen.title}` : ''}
              {seen.watchedAt ? ` · ${fmtDate(seen.watchedAt)}` : ''}
              {seen.source && <> <Badge kind="muted">{SOURCE_LABEL[seen.source] ?? seen.source}</Badge></>}
            </p>
            <p className="muted">{next ? `Next: ${epCode(next)} · ${p.remaining} left` : `Caught up · ${p.watched} of ${p.aired}`}</p>
          </>
        )}
        {mode === 'ended' &&<><p className="muted">{show.status} · {p.percent}% complete ({p.watched} of {p.aired})</p><ProgressBar percent={p.percent} /></>}
      </div>
    </Link>
  );
}
