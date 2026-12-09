import { createContext, useContext, useEffect, useState } from 'react';

const RouterContext = createContext({ path: '/', query: new URLSearchParams() });

function current() {
  return {
    path: window.location.pathname.replace(/\/+$/, '') || '/',
    query: new URLSearchParams(window.location.search),
  };
}

export function RouterProvider({ children }) {
  const [loc, setLoc] = useState(current);

  useEffect(() => {
    const onPop = () => setLoc(current());
    window.addEventListener('popstate', onPop);
    // Intercept plain left-clicks on internal links so the app never reloads.
    const onClick = (ev) => {
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      const a = ev.target.closest && ev.target.closest('a[href]');
      if (!a) return;
      const href = a.getAttribute('href');
      // Only same-document paths are ours. Every non-http scheme (blob:, data:,
      // mailto:, file:) belongs to the browser — rewriting one into history,
      // e.g. a blob: URL from the CSV download, throws SecurityError.
      if (!href || !href.startsWith('/') || href.startsWith('//')) return;
      if (a.target === '_blank') return;
      ev.preventDefault();
      navigate(href);
    };
    document.addEventListener('click', onClick);
    return () => {
      window.removeEventListener('popstate', onPop);
      document.removeEventListener('click', onClick);
    };
  }, []);

  return <RouterContext.Provider value={loc}>{children}</RouterContext.Provider>;
}

export function navigate(to) {
  if (to === window.location.pathname + window.location.search) return;
  window.history.pushState({}, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.scrollTo(0, 0);
}

export function useRouter() {
  return useContext(RouterContext);
}

export function Link({ href, children, className, ...rest }) {
  return (
    <a href={href} className={className} {...rest}>
      {children}
    </a>
  );
}
