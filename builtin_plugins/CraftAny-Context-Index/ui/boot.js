(function () {
  var q = new URLSearchParams(window.location.search);
  var surf = (q.get('surface') || '').trim();
  if (surf) {
    document.documentElement.dataset.surface = surf;
  }
  var theme = (q.get('theme') || '').trim().toLowerCase();
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.dataset.theme = theme;
  }
})();
