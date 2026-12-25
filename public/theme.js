// Applies the stored theme before the first paint. Without a stored theme the CSS follows the system.
// The key and the values are shared with src/web/lib/theme.ts.
try {
  const theme = localStorage.getItem('syncal.theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch {
  // Storage is blocked: follow the system.
}
