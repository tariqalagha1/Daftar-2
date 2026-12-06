// A small hand-drawn icon set (stroke paths on a 24×24 grid).
const paths = {
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm9 16-4.5-4.5',
  bell: 'M6 9a6 6 0 1 1 12 0c0 5 2 6 2 6H4s2-1 2-6Zm4 9a2 2 0 0 0 4 0',
  home: 'M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1Z',
  invoice: 'M6 3h12v18l-3-2-3 2-3-2-3 2Zm3 5h6M9 12h6M9 16h3',
  cart: 'M4 5h2l2 10h9l2-7H7m1 12a1 1 0 1 0 2 0 1 1 0 0 0-2 0m8 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0',
  box: 'M4 8 12 4l8 4v8l-8 4-8-4Zm0 0 8 4 8-4M12 12v8',
  users: 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3 20c0-3 2.2-5 5-5s5 2 5 5m3-5c2.5.3 4 2.3 4 5',
  book: 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3Zm0 0v13m4-9h6m-6 4h6',
  people: 'M12 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-7 9c0-3.5 3-6 7-6s7 2.5 7 6',
  card: 'M3 8h18v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 0V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v1M3 12h18',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8-3 2 1-2 4-2-.6-2 1.2L15 21h-4l-.6-2.4-2-1.2L6 18l-2-4 2-1v-2l-2-1 2-4 2.4.6 2-1.2L11 3h4l.6 2.4 2 1.2L20 6l2 4-2 1Z',
  plus: 'M12 5v14M5 12h14',
  edit: 'M4 20h4l10-10-4-4L4 16Zm10-14 2-2 4 4-2 2',
  trash: 'M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13',
  eye: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Zm10 2.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
  eyeOff: 'M3 3l18 18M10.5 6.2A10 10 0 0 1 12 6c6.5 0 10 6 10 6a17 17 0 0 1-2.6 3.3M6.5 8.5A16 16 0 0 0 2 12s3.5 6 10 6c1.4 0 2.6-.3 3.7-.7',
  download: 'M12 4v10m0 0 4-4m-4 4-4-4M5 19h14',
  chevron: 'M9 6l6 6-6 6',
  chevronDown: 'M6 9l6 6 6-6',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'M5 13l4 4 10-10',
  back: 'M15 5l-7 7 7 7',
  menu: 'M4 7h16M4 12h16M4 17h16',
  logout: 'M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 8l-4 4 4 4M6 12h9',
  print: 'M7 8V3h10v5M7 18H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2M7 14h10v7H7Z',
  chart: 'M4 20V10m5 10V4m5 16v-7m5 7V7',
  wallet: 'M3 7h15a3 3 0 0 1 3 3v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 0V6a2 2 0 0 1 2-2h11M16 12h2',
  grid: 'M4 4h7v7H4Zm9 0h7v7h-7ZM4 13h7v7H4Zm9 0h7v7h-7Z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v5l3 2',
  tag: 'M3 12 12 3h9v9l-9 9Zm13-6h.01',
  filter: 'M3 5h18l-7 8v6l-4-2v-4Z',
  refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 4v4h-4',
};

export default function Icon({ name, size = 18, className = '', strokeWidth = 1.7 }) {
  const d = paths[name] || paths.grid;
  return (
    <svg
      className={`ico ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

export function Logo({ light, compact }) {
  return (
    <span className={`logo-mark${light ? ' light' : ''}`} style={{ alignItems: 'center' }}>
      <span className="tile">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4.5" y="3" width="15" height="18" rx="3" stroke="currentColor" strokeWidth="1.8" />
          <path d="M8 8h8M8 12h8M8 16h4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </span>
      {!compact && <span className="word">دفتر</span>}
    </span>
  );
}
