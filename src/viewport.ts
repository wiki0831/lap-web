// iOS 26 home-screen apps lay the viewport out below the status bar, so fixed
// elements with bottom: 0 stop short of the screen's bottom edge by about the
// status bar's height, and the page background shows through underneath.
// Measure that gap and expose it as --viewport-gap so the map and the bottom
// sheet can extend into it. It is 0 in browsers and wherever the bug is fixed.

const MAX_GAP = 120;

function standalone() {
  return (
    matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function measure() {
  let gap = 0;
  if (standalone()) {
    // iOS keeps screen.width/height in portrait order whatever the orientation.
    const long = Math.max(screen.width, screen.height);
    const short = Math.min(screen.width, screen.height);
    const full = innerHeight > innerWidth ? long : short;
    gap = full - innerHeight;
    if (!(gap > 0 && gap <= MAX_GAP)) gap = 0;
  }
  document.documentElement.style.setProperty('--viewport-gap', `${gap}px`);
}

export function bindViewportGap() {
  measure();
  addEventListener('resize', measure);
  addEventListener('orientationchange', () => setTimeout(measure, 300));
}
