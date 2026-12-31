import type { SVGProps } from "react";

export function LiveVoiceFastIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <path d="M2 10v3" />
      <path d="M6 6v11" />
      <path d="M10 3v18" />
      <path d="M14 8v5" />
      <path d="M18 5v3.5" />
      <path
        d="M20.2 11L14.8 17.5H18.4L17.4 23L22.8 16.5H19.2L20.2 11Z"
        fill="currentColor"
        stroke="none"
      />
    </svg>
  );
}
