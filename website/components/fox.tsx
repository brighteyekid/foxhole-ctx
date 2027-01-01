/** The fox from assets/logo.svg, without the ground line. */
export function Fox({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="7 5 50 44" aria-hidden="true">
      <path
        fill="#d96c1f"
        d="M8 8c0-2 2-3 3.600-1.600L24 17h16L52.400 6.400C54 5 56 6 56 8v20c0 6-3 11-7 15l-6 6H21l-6-6c-4-4-7-9-7-15z"
      />
      <path
        fill="#f5d9c2"
        d="M8 29c6-1 13 0 17 6l7 14H21l-6-6c-4-4-6.500-8-7-14zM56 29c-6-1-13 0-17 6l-7 14h11l6-6c4-4 6.500-8 7-14z"
      />
    </svg>
  );
}
