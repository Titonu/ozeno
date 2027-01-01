/* Applies the remembered theme and row height before the first paint. Loaded as a plain script so it blocks. */
(function () {
  var root = document.documentElement;
  function stored(key, allowed, fallback) {
    try {
      var value = localStorage.getItem(key);
      return allowed.indexOf(value) === -1 ? fallback : value;
    } catch (_blocked) {
      return fallback;
    }
  }
  root.dataset.theme = stored("oz-theme", ["light", "dark"], "light");
  root.dataset.density = stored("oz-density", ["compact", "default", "comfortable"], "default");
})();
