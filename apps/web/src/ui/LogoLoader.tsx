import type { CSSProperties } from "react";

// public/logo-genus.png (white mark on transparent): served under the app base, e.g. /genusvisualizador/logo-genus.png
export const LOGO_URL = `${import.meta.env.BASE_URL}logo-genus.png`;

/** Company mark inside a spinning ring: the app's loading indicator at any size. */
export function LogoLoader({ size = 72 }: { size?: number }) {
  return (
    <span className="logo-loader" style={{ "--s": `${size}px` } as CSSProperties} aria-hidden="true">
      <img src={LOGO_URL} alt="" draggable={false} />
    </span>
  );
}

/** Full-area loading screen (study lookup, lazy views). The same markup is in index.html so it shows before the bundle arrives. */
export function Splash({ message, hint }: { message: string; hint?: string }) {
  return (
    <div className="splash" role="status" aria-live="polite">
      <LogoLoader size={96} />
      <p className="splash-msg">{message}</p>
      {hint && <p className="splash-hint">{hint}</p>}
      <span className="splash-bar" aria-hidden="true"><i /></span>
    </div>
  );
}
