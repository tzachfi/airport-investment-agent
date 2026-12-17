const PATHS = {
  plane: 'M3 20h18M4 13l3 2 13-5a2 2 0 0 0-1.500-3.700L14 8 8 4 6 5l4 5-4 1.500L4 10l-1 .5z',
  plus: 'M12 5v14M5 12h14',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5',
  sidebar: 'M4 5h16v14H4zM9.500 5v14',
  chart: 'M5 20v-7M12 20V4M19 20v-11',
  check: 'M5 12.500l4.500 4.500L19 7.500',
  alert: 'M12 6v7M12 17.500v.01',
  minus: 'M6 12h12',
  sync: 'M19 8a8 8 0 0 0-14.500 1M5 16a8 8 0 0 0 14.500-1M19 3v5h-5M5 21v-5h5',
  stop: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.500 9.500h5v5h-5z',
  thought: 'M5 5h14v11H11l-4 4v-4H5z',
  chevron: 'M6 9l6 6 6-6',
} as const;

/** Decorative: always put a text label next to it or on its button. */
export function Icon({ name, size = 18 }: { name: keyof typeof PATHS; size?: number }) {
  return (
    <svg
      className={`icon icon-${name}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
