// The dark theme from the first paint. The app's window already follows the theme the user chose
// (main sets it before the page loads: lib/window-setup.cjs), so what the page is told to prefer is
// that theme. src/catalog-ui.js applies the setting itself a moment later, once it is read.
if (window.scalemaxAPI && window.matchMedia('(prefers-color-scheme: dark)').matches) {
  document.documentElement.dataset.theme = 'dark';
}
