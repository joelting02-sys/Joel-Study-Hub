import React, { useId } from 'react';

interface StudyHubLogoProps {
  size?: number;
  className?: string;
}

/**
 * Panelo-inspired geometric StudyHub brand mark:
 * Open-book dual leaves inside a carbon-graphite squircle with a cobalt bookmark ribbon.
 */
export const StudyHubLogo: React.FC<StudyHubLogoProps> = ({ size = 28, className = '' }) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const bgId = `studyhub-logo-bg-${uid}`;
  const ribbonId = `studyhub-logo-ribbon-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={`shrink-0 select-none ${className}`.trim()}
    >
      <defs>
        <linearGradient id={bgId} x1="4" y1="2" x2="28" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#222228" />
          <stop offset="100%" stopColor="#111115" />
        </linearGradient>
        <linearGradient id={ribbonId} x1="19.15" y1="6" x2="23.3" y2="16.35" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#688BFF" />
          <stop offset="100%" stopColor="#4062E0" />
        </linearGradient>
      </defs>

      <rect x="0.5" y="0.5" width="31" height="31" rx="8" fill={`url(#${bgId})`} />
      <rect
        x="1"
        y="1"
        width="30"
        height="30"
        rx="7.5"
        fill="none"
        stroke="rgba(255,255,255,0.16)"
        strokeWidth="1"
      />

      {/* Left open-book leaf */}
      <path
        d="M6.5 10.4 C6.5 9.07 7.57 8 8.9 8 H13.6 C14.54 8 15.3 8.76 15.3 9.7 V23.4 C14.42 22.78 13.36 22.45 12.25 22.45 H8.9 C7.57 22.45 6.5 21.38 6.5 20.05 Z"
        fill="#F3F4F6"
      />
      <rect x="8.65" y="11.9" width="4.5" height="1.65" rx="0.825" fill="#18181B" fillOpacity="0.78" />
      <rect x="8.65" y="15.2" width="3.5" height="1.65" rx="0.825" fill="#18181B" fillOpacity="0.32" />
      <rect x="8.65" y="18.5" width="4.5" height="1.65" rx="0.825" fill="#4062E0" />

      {/* Right open-book leaf */}
      <path
        d="M25.5 10.4 C25.5 9.07 24.43 8 23.1 8 H18.4 C17.46 8 16.7 8.76 16.7 9.7 V23.4 C17.58 22.78 18.64 22.45 19.75 22.45 H23.1 C24.43 22.45 25.5 21.38 25.5 20.05 Z"
        fill="#FFFFFF"
      />
      <rect x="18.95" y="18.5" width="4.4" height="1.65" rx="0.825" fill="#18181B" fillOpacity="0.22" />

      {/* Cobalt bookmark ribbon */}
      <path
        d="M19.15 7.05 C19.15 6.47 19.62 6 20.2 6 H22.25 C22.83 6 23.3 6.47 23.3 7.05 V16.35 L21.225 14.65 L19.15 16.35 Z"
        fill={`url(#${ribbonId})`}
      />
    </svg>
  );
};
